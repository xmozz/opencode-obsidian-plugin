import { Plugin, WorkspaceLeaf, Notice, PluginSettingTab, Setting, TFile } from "obsidian";
import { DEFAULT_SETTINGS, type PluginSettings } from "./settings";
import { connectShared, describeConnectionError, getLastAttempt, type Connection } from "./opencode/connection";
import { OpenCodeChatView, VIEW_TYPE_OPENCODE } from "./ui/chat-view";
import { ConfirmModal } from "./ui/confirm-modal";
import { ReviewController } from "./review/review-store";
import type { OpenCodeClient } from "@opencode/client";

export default class OpenCodePlugin extends Plugin {
	settings!: PluginSettings;
	client: OpenCodeClient | null = null;
	endpointUrl = "";
	sharedService = false;
	loadedData: Record<string, unknown> | null = null;
	review!: ReviewController;
	private connecting = false;

	/** Vault root = opencode project directory. Sessions are scoped to it. */
	vaultDir(): string {
		try {
			const adapter = this.app.vault.adapter as unknown as {
				getBasePath?: () => string;
			};
			if (typeof adapter.getBasePath === "function") return adapter.getBasePath();
		} catch {
			/* mobile / unsupported */
		}
		return "";
	}

	async onload(): Promise<void> {
		this.loadedData = ((await this.loadData()) ?? {}) as Record<string, unknown>;
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(this.loadedData.settings ?? {}) as Partial<PluginSettings>,
		);
		// Migrate the legacy autoApprove boolean to the three-way permissionMode.
		const legacy = (this.loadedData.settings ?? {}) as Record<string, unknown>;
		if (typeof legacy.permissionMode !== "string") {
			this.settings.permissionMode = legacy.autoApprove === true ? "full" : "safe";
		}

		this.review = new ReviewController(this);

		this.registerView(VIEW_TYPE_OPENCODE, (leaf) => new OpenCodeChatView(leaf, this));

		this.addRibbonIcon("bot", "Open OpenCode", () => void this.activateView());

		this.addCommand({
			id: "open-opencode",
			name: "Open OpenCode chat",
			callback: () => void this.activateView(),
		});
		this.addCommand({
			id: "opencode-new-session",
			name: "New OpenCode session",
			callback: async () => {
				await this.activateView();
				const view = this.chatView();
				if (view) void view["newTab"]();
			},
		});
		for (let i = 1; i <= 9; i++) {
			this.addCommand({
				id: `opencode-tab-${i}`,
				name: `Switch to tab ${i}`,
				callback: async () => {
					await this.activateView();
					const view = this.chatView();
					if (view && view.tabs[i - 1]) {
						view.activeTabId = view.tabs[i - 1].tabId;
						view["renderTabs"]();
						view["renderContent"]();
					}
				},
			});
		}

		this.addCommand({
			id: "opencode-toggle-change-review",
			name: "Toggle inline change review",
			callback: async () => {
				this.settings.reviewChanges = !this.settings.reviewChanges;
				await this.saveSettings();
				this.review.setEnabled(this.settings.reviewChanges);
				new Notice(
					this.settings.reviewChanges
						? "Inline change review on — agent edits will be highlighted in the note."
						: "Inline change review off.",
				);
			},
		});
		this.addCommand({
			id: "opencode-accept-note-changes",
			name: "Accept all agent changes in current note",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.review.has(file.path)) return false;
				if (!checking) void this.review.acceptAll(file.path);
				return true;
			},
		});
		this.addCommand({
			id: "opencode-revert-note-changes",
			name: "Revert all agent changes in current note",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.review.has(file.path)) return false;
				if (!checking) {
					new ConfirmModal(
						this.app,
						"Revert agent changes",
						`Restore "${file.path}" to its state before the agent edited it?`,
						"Revert",
						() => void this.review.revertAll(file.path),
					).open();
				}
				return true;
			},
		});
		this.addCommand({
			id: "opencode-review-next-change",
			name: "Review next change",
			checkCallback: (checking) => {
				const next = this.review.pending()[0];
				if (!next) return false;
				if (!checking) {
					const target = this.app.vault.getAbstractFileByPath(next.file);
					if (target instanceof TFile) {
						void this.app.workspace.getLeaf(false).openFile(target);
					}
				}
				return true;
			},
		});

		this.addSettingTab(new OpenCodeSettingTab(this.app, this));

		// Connect lazily but eagerly: shared background service = same sessions as CLI.
		void this.ensureConnected();
		this.registerInterval(window.setInterval(() => void this.ensureConnected(true, true), 60_000));
	}

	onunload(): void {
		// Shared service stays alive for the CLI — do NOT stop it here.
		this.review?.dispose();
		this.client = null;
	}

	async saveSettings(): Promise<void> {
		await this.saveData({ ...(this.loadedData ?? {}), settings: this.settings });
		this.loadedData = { ...(this.loadedData ?? {}), settings: this.settings };
	}

	async saveData(data: unknown): Promise<void> {
		this.loadedData = (data ?? {}) as Record<string, unknown>;
		await super.saveData(data);
	}

	/** Ask the renderer for permission once (Electron maps this to an OS prompt). */
	async requestNotificationPermission(): Promise<void> {
		try {
			const N = (window as { Notification?: typeof Notification }).Notification;
			if (!N) {
				new Notice("System notifications are unavailable in this environment.");
				return;
			}
			if (N.permission === "default") await N.requestPermission();
		} catch {
			/* notifications are optional */
		}
	}

	chatView(): OpenCodeChatView | null {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_OPENCODE);
		return (leaves[0]?.view as OpenCodeChatView | undefined) ?? null;
	}

	isConnecting(): boolean {
		return this.connecting;
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = null;
		const leaves = workspace.getLeavesOfType(VIEW_TYPE_OPENCODE);
		if (leaves.length > 0) leaf = leaves[0];
		else leaf = workspace.getRightLeaf(false);
		if (!leaf) leaf = workspace.getLeaf(true);
		await leaf.setViewState({ type: VIEW_TYPE_OPENCODE, active: true });
		if (leaf.view instanceof OpenCodeChatView) {
			workspace.revealLeaf(leaf);
		}
		void this.ensureConnected();
	}

	async ensureConnected(quiet = false, verifyExisting = false): Promise<boolean> {
		if (this.connecting) return this.client !== null;
		if (this.client && !verifyExisting) return true;
		if (this.client && verifyExisting) {
			this.connecting = true;
			try {
				await this.client.server.info({ signal: AbortSignal.timeout(5000) });
				return true;
			} catch {
				this.client = null;
				this.endpointUrl = "";
				this.sharedService = false;
			} finally {
				this.connecting = false;
			}
		}
		this.connecting = true;
		this.chatView()?.setConnecting(true, "opencode is starting…");
		try {
			const conn: Connection = await connectShared(
				this.settings.opencodeBin,
				this.settings.opencodeExtraEnv,
				(line) => {
					const view = this.chatView() as unknown as {
						setStatus?: (s: string) => void;
						setConnecting?: (active: boolean, detail?: string) => void;
					} | null;
					view?.setStatus?.(line);
					view?.setConnecting?.(true, line);
				},
			);
			this.client = conn.client;
			this.endpointUrl = conn.endpointUrl;
			this.sharedService = conn.sharedService;
			this.chatView()?.onConnected();
			return true;
		} catch (e) {
			if (!quiet) {
				new Notice(`OpenCode: ${describeConnectionError(e)}`);
			}
			const view = this.chatView() as unknown as {
				setStatus?: (s: string) => void;
				setConnecting?: (active: boolean, detail?: string) => void;
			} | null;
			view?.setConnecting?.(false);
			view?.setStatus?.(`Not connected: ${describeConnectionError(e)}`);
			return false;
		} finally {
			this.connecting = false;
		}
	}
}

class OpenCodeSettingTab extends PluginSettingTab {
	plugin: OpenCodePlugin;

	constructor(app: import("obsidian").App, plugin: OpenCodePlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "OpenCode — shared native sessions" });
		containerEl.createEl("p", {
			text: "Conversations are native opencode sessions in this vault's project scope. The plugin talks to the same background service as the CLI, so /session lists the same sessions everywhere. Nothing is stored in extra conversation files — only UI state (open tabs) lives in Obsidian's plugin data.",
		});

		new Setting(containerEl)
			.setName("OpenCode binary")
			.setDesc(
				"Command or absolute path used for the shared background service. On Windows, npm shims (opencode.cmd/.ps1) cannot be spawned directly — point this at opencode.exe if auto-detection fails.",
			)
			.addText((t) =>
				t.setValue(this.plugin.settings.opencodeBin).onChange(async (v) => {
					this.plugin.settings.opencodeBin = v.trim() || "opencode";
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Extra environment")
			.addTextArea((t) => {
				t.setValue(this.plugin.settings.opencodeExtraEnv);
				t.inputEl.rows = 4;
				t.inputEl.placeholder = "OPENCODE_ENABLE_EXA=1\nANTHROPIC_API_KEY=…";
				t.onChange(async (v) => {
					this.plugin.settings.opencodeExtraEnv = v;
					await this.plugin.saveSettings();
				});
				return t;
			});
		new Setting(containerEl)
			.setName("Permission mode")
			.setDesc(
				"Full access approves every request automatically. Vault only auto-approves file access inside the vault and asks for anything outside. Safe asks for every request.",
			)
			.addDropdown((d) =>
				d
					.addOption("full", "Full access")
					.addOption("vault", "Vault only")
					.addOption("safe", "Safe (ask always)")
					.setValue(this.plugin.settings.permissionMode)
					.onChange(async (v) => {
						this.plugin.settings.permissionMode = v as PluginSettings["permissionMode"];
						await this.plugin.saveSettings();
						this.plugin.chatView()?.applyPermissionMode();
					}),
			);
		new Setting(containerEl)
			.setName("Read-only")
			.setDesc(
				"Use opencode's native plan agent: it explores and plans without editing normal project files. Shell commands still ask for approval. Applies to Full access and Vault only; Safe always asks regardless.",
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.permissionReadOnly).onChange(async (v) => {
					this.plugin.settings.permissionReadOnly = v;
					await this.plugin.saveSettings();
					this.plugin.chatView()?.applyPermissionMode();
				}),
			);
		containerEl.createEl("h3", { text: "Inline change review" });
		containerEl.createEl("p", {
			text: "Shows agent edits directly inside the note editor with word-level highlights and accept/revert buttons. The agent writes the file immediately, so accepting keeps the change and reverting writes the old text back. Review markers exist only in edit/live preview — reading mode and the file itself are never touched.",
		});
		new Setting(containerEl)
			.setName("Review changes inline")
			.setDesc(
				"Toggle from the chat composer. When off, the plugin adds no snapshots or decorations at all.",
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.reviewChanges).onChange(async (v) => {
					this.plugin.settings.reviewChanges = v;
					await this.plugin.saveSettings();
					this.plugin.review.setEnabled(v);
				}),
			);
		new Setting(containerEl)
			.setName("Always show review buttons")
			.setDesc("Keep the ✓/↩ buttons visible instead of revealing them on hover.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.reviewAlwaysShowButtons).onChange(async (v) => {
					this.plugin.settings.reviewAlwaysShowButtons = v;
					await this.plugin.saveSettings();
					this.plugin.review.applyAlwaysShowClass();
				}),
			);
		new Setting(containerEl)
			.setName("Open changed notes automatically")
			.setDesc("Open the first changed note when an agent turn finishes.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.reviewAutoOpen).onChange(async (v) => {
					this.plugin.settings.reviewAutoOpen = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Font size")
			.setDesc("Base font size of the chat messages — answers, tool calls and reasoning scale with it (also adjustable with A− / A+ or Ctrl+scroll).")
			.addSlider((s) =>
				s
					.setLimits(9, 24, 1)
					.setValue(this.plugin.settings.fontSize)
					.setDynamicTooltip()
					.onChange(async (v) => {
						this.plugin.settings.fontSize = v;
						await this.plugin.saveSettings();
						this.plugin.chatView()?.applyFontSize();
					}),
			);
		new Setting(containerEl)
			.setName("Push notifications")
			.setDesc("Notify when an agent finishes a response while Obsidian is not focused.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.notifyOnDone).onChange(async (v) => {
					this.plugin.settings.notifyOnDone = v;
					await this.plugin.saveSettings();
					if (v) await this.plugin.requestNotificationPermission();
				}),
			);
		new Setting(containerEl)
			.setName("Notification content")
			.setDesc("Include the start of the response (or the whole answer when it is short). Off = generic notification.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.notifyWithContent).onChange(async (v) => {
					this.plugin.settings.notifyWithContent = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("LaTeX math hint")
			.setDesc("Stores a per-session instruction so the model formats math as LaTeX instead of code blocks. Applies when a session is opened.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.latexHint).onChange(async (v) => {
					this.plugin.settings.latexHint = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Auto-attach focused file")
			.setDesc("Automatically attach the focused note or PDF as context when the chat starts, like Grimoire.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.autoAttachActiveFile).onChange(async (v) => {
					this.plugin.settings.autoAttachActiveFile = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Max tabs")
			.addSlider((s) =>
				s.setLimits(1, 20, 1).setValue(this.plugin.settings.maxTabs).onChange(async (v) => {
					this.plugin.settings.maxTabs = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Always expand working details")
			.setDesc(
				"Thinking and tool calls are folded into a collapsed “Working” block so only the answer is visible. Enable this to have that block expanded by default (you can still collapse it per session).",
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.workingExpanded).onChange(async (v) => {
					this.plugin.settings.workingExpanded = v;
					await this.plugin.saveSettings();
					this.plugin.chatView()?.applyWorkingExpanded();
				}),
			);
		new Setting(containerEl)
			.setName("Send only with button")
			.setDesc("Disable Enter-to-send in the composer.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.sendWithButtonOnly).onChange(async (v) => {
					this.plugin.settings.sendWithButtonOnly = v;
					await this.plugin.saveSettings();
					this.plugin.chatView()?.updateComposerPlaceholder();
				}),
			);
		new Setting(containerEl)
			.setName("Refresh sessions on open")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.refreshOnOpen).onChange(async (v) => {
					this.plugin.settings.refreshOnOpen = v;
					await this.plugin.saveSettings();
				}),
			);
		new Setting(containerEl)
			.setName("Reconnect")
			.setDesc("Reconnect to the shared opencode background service.")
			.addButton((b) =>
				b.setButtonText("Reconnect").onClick(async () => {
					this.plugin.client = null;
					const ok = await this.plugin.ensureConnected();
					new Notice(ok ? "OpenCode reconnected" : "OpenCode reconnect failed");
				}),
			);
		new Setting(containerEl)
			.setName("Copy connection diagnostics")
			.setDesc("Copies the last connection attempt (binary, log) for troubleshooting.")
			.addButton((b) =>
				b.setButtonText("Copy").onClick(async () => {
					const attempt = getLastAttempt();
					const text = JSON.stringify(
						{
							endpoint: this.plugin.endpointUrl || null,
							connected: this.plugin.client !== null,
							vaultDir: this.plugin.vaultDir(),
							attempt,
						},
						null,
						2,
					);
					try {
						await navigator.clipboard.writeText(text);
						new Notice("Diagnostics copied to clipboard");
					} catch {
						new Notice("Could not access clipboard");
					}
				}),
			);
	}
}

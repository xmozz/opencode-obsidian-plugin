import { MarkdownView, Notice, TFile } from "obsidian";
import type { EditorView } from "@codemirror/view";
import type OpenCodePlugin from "../main";
import {
	acceptGroups,
	buildChangeGroups,
	groupsForLine,
	reverseApplyPatch,
	revertGroups,
	type ChangeGroup,
} from "./diff";
import {
	applyReview,
	clearReview,
	type ReviewRender,
	type ReviewRenderGroup,
	type ReviewRenderLine,
} from "./editor-decorations";

export interface ReviewEntry {
	file: string;
	/** Text the user has accepted so far (starts at the pre-turn snapshot). */
	baseline: string;
	/** Last known current text. */
	live: string;
	groups: ChangeGroup[];
	createdAt: number;
	/** The file did not exist before the agent turn. */
	created: boolean;
	/** The file no longer exists (deleted during/after the turn). */
	deleted: boolean;
}

/** Maps a position in `oldText` to the same spot after the diff changes. */
function mapPosition(pos: number, changes: ChangeGroup[]): number {
	let delta = 0;
	for (const change of changes) {
		if (change.baseEnd <= pos) {
			delta += change.curEnd - change.curStart - (change.baseEnd - change.baseStart);
			continue;
		}
		if (change.baseStart >= pos) break;
		if (change.baseStart === change.baseEnd) return change.curStart;
		return change.curStart + Math.min(pos - change.baseStart, change.curEnd - change.curStart);
	}
	return pos + delta;
}


interface ToolInfo {
	name: string;
	input: Record<string, unknown>;
}

interface TurnSnapshot {
	sessionID: string;
	startedAt: number;
	/** Vault path -> text captured before the tool ran / prompt was sent. */
	files: Map<string, string>;
	/** Vault path -> unified patches emitted by edit/write tools. */
	patches: Map<string, string[]>;
	created: Set<string>;
	existing: Set<string>;
	tools: Map<string, ToolInfo>;
}

export interface PendingFile {
	file: string;
	count: number;
}

function editorViewOf(view: MarkdownView): EditorView | null {
	const cm = (view.editor as unknown as { cm?: EditorView }).cm;
	return cm ?? null;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Tracks agent edits per note and renders them as inline review decorations.
 *
 * Changes are already on disk when the agent finishes; "accept" advances the
 * baseline (the change is kept), "revert" writes the old text back. This is a
 * post-hoc review layer, not a write gate — use Safe permission mode for that.
 */
export class ReviewController {
	private entries = new Map<string, ReviewEntry>();
	private snapshots = new Map<string, TurnSnapshot>();
	private listeners = new Set<() => void>();
	private enabled: boolean;
	private refreshAttempts = new Map<string, number>();
	private pendingPaths = new Set<string>();
	private pendingAll = false;
	private refreshTimer: number | null = null;
	private disposed = false;

	private get app() {
		return this.plugin.app;
	}

	constructor(private readonly plugin: OpenCodePlugin) {
		this.enabled = plugin.settings.reviewChanges;
		this.applyAlwaysShowClass();
		const app = plugin.app;
		plugin.registerEvent(app.workspace.on("file-open", () => this.scheduleRefresh()));
		plugin.registerEvent(app.workspace.on("active-leaf-change", () => this.scheduleRefresh()));
		plugin.registerEvent(app.workspace.on("layout-change", () => this.scheduleRefresh()));
		plugin.registerEvent(
			app.vault.on("modify", (file) => {
				if (this.entries.has(file.path)) void this.syncExternal(file.path);
			}),
		);
		plugin.registerEvent(
			app.vault.on("delete", (file) => this.onFileDeleted(file.path)),
		);
		plugin.registerEvent(
			app.vault.on("rename", (file, oldPath) => this.onFileRenamed(oldPath, file.path)),
		);
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	setEnabled(on: boolean): void {
		this.enabled = on;
		if (!on) {
			this.snapshots.clear();
			this.clearAllDecorations();
		} else {
			this.scheduleRefresh();
		}
		this.emit();
	}

	applyAlwaysShowClass(): void {
		if (!document.body) return;
		document.body.classList.toggle(
			"ocs-review-always",
			this.plugin.settings.reviewAlwaysShowButtons,
		);
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	pending(): PendingFile[] {
		const out: PendingFile[] = [];
		for (const entry of this.entries.values()) {
			if (entry.groups.length > 0) out.push({ file: entry.file, count: entry.groups.length });
		}
		return out;
	}

	has(file: string): boolean {
		return this.entries.has(file);
	}

	refreshFile(file: string): void {
		this.refresh(file);
	}

	// -------------------------------------------------------------------------
	// Turn lifecycle
	// -------------------------------------------------------------------------

	/**
	 * Captures the pre-turn state of every open note (plus attached vault files)
	 * right before the prompt is sent. No snapshot = no review for that file.
	 */
	async beforePrompt(sessionID: string, extraFiles: string[] = []): Promise<void> {
		if (!this.enabled) {
			this.snapshots.delete(sessionID);
			return;
		}
		if (this.snapshots.has(sessionID)) await this.finalizeTurn(sessionID);

		const snapshot: TurnSnapshot = {
			sessionID,
			startedAt: Date.now(),
			files: new Map(),
			patches: new Map(),
			created: new Set(),
			existing: new Set(),
			tools: new Map(),
		};

		for (const view of this.openMarkdownViews()) {
			const file = view.file;
			if (!file) continue;
			snapshot.files.set(file.path, view.editor.getValue());
			snapshot.existing.add(file.path);
		}

		for (const raw of extraFiles) {
			const path = this.toVaultPath(raw);
			if (!path || snapshot.files.has(path)) continue;
			const view = this.markdownViewFor(path);
			if (view) {
				snapshot.files.set(path, view.editor.getValue());
				snapshot.existing.add(path);
				continue;
			}
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) {
				try {
					snapshot.files.set(path, await this.app.vault.read(file));
					snapshot.existing.add(path);
				} catch {
					/* unreadable — the patch fallback may still cover it */
				}
			}
		}

		this.snapshots.set(sessionID, snapshot);
	}

	noteToolName(sessionID: string, toolID: string, name: string): void {
		const snapshot = this.snapshots.get(sessionID);
		if (!snapshot || !toolID) return;
		const info = snapshot.tools.get(toolID) ?? { name: "", input: {} };
		info.name = name;
		snapshot.tools.set(toolID, info);
	}

	noteToolInput(sessionID: string, toolID: string, input: Record<string, unknown>): void {
		const snapshot = this.snapshots.get(sessionID);
		if (!snapshot || !toolID) return;
		const info = snapshot.tools.get(toolID) ?? { name: "", input: {} };
		info.input = input ?? {};
		snapshot.tools.set(toolID, info);
		void this.captureToolTarget(snapshot, info.input);
	}

	noteToolResult(
		sessionID: string,
		toolID: string,
		metadata: Record<string, unknown> | undefined,
	): void {
		const snapshot = this.snapshots.get(sessionID);
		if (!snapshot) return;
		const tool = snapshot.tools.get(toolID);
		const rawFiles = Array.isArray(metadata?.files) ? metadata.files : [];
		let sawPatch = false;
		for (const raw of rawFiles as Array<Record<string, unknown>>) {
			const rawPath = typeof raw?.file === "string" ? raw.file : "";
			const patch = typeof raw?.patch === "string" ? raw.patch : "";
			const path = this.toVaultPath(rawPath);
			if (!path || !patch) continue;
			const list = snapshot.patches.get(path) ?? [];
			list.push(patch);
			snapshot.patches.set(path, list);
			if (raw.created === true || /^@@ -0,0 /.test(patch)) snapshot.created.add(path);
			sawPatch = true;
		}

		// The server does not always include a patch for brand-new files: fall
		// back to the write tool input so the note can still be reviewed.
		if (!sawPatch && tool?.name === "write") {
			const content = typeof tool.input.content === "string" ? tool.input.content : "";
			const rawPath = this.inputPath(tool.input);
			const path = rawPath ? this.toVaultPath(rawPath) : null;
			if (path && content) {
				const lines = content.split("\n");
				const patch = `@@ -0,0 +1,${lines.length} @@\n${lines
					.map((line) => `+${line}`)
					.join("\n")}`;
				const list = snapshot.patches.get(path) ?? [];
				list.push(patch);
				snapshot.patches.set(path, list);
				if (!snapshot.existing.has(path)) snapshot.created.add(path);
			}
		}
	}

	/** Compares snapshots/patches against the resulting files and opens reviews. */
	async finalizeTurn(sessionID: string): Promise<void> {
		const snapshot = this.snapshots.get(sessionID);
		if (!snapshot) return;
		this.snapshots.delete(sessionID);

		// Obsidian needs a beat to reload externally written files.
		await delay(250);

		// Prefer files that a mutating tool actually touched. Falling back to all
		// snapshot files keeps shell-based edits reviewable.
		const touched = new Set<string>(snapshot.patches.keys());
		const mutating = /(edit|write|patch|create|replace|insert|delete|move|rename)/i;
		for (const tool of snapshot.tools.values()) {
			if (!mutating.test(tool.name)) continue;
			const raw = this.inputPath(tool.input);
			const path = raw ? this.toVaultPath(raw) : null;
			if (path) touched.add(path);
		}
		const paths =
			touched.size > 0
				? touched
				: new Set<string>([...snapshot.files.keys(), ...snapshot.patches.keys()]);
		let changed = 0;
		for (const path of paths) {
			let after: string | null = null;
			try {
				after = await this.readAfter(snapshot.files.get(path) ?? "", path);
			} catch {
				after = null;
			}

			let before: string | null = null;
			if (snapshot.created.has(path)) {
				before = "";
			} else {
				const patches = snapshot.patches.get(path);
				if (patches && patches.length > 0) before = this.reverseChain(after, patches);
			}
			if (before === null && snapshot.files.has(path)) {
				before = snapshot.files.get(path) ?? null;
			}
			if (before === null) continue;

			if (after === null) {
				if (before === "") continue; // created and deleted within the turn
				if (this.merge(path, before, "", snapshot.existing.has(path), true)) changed++;
				continue;
			}
			if (before === after) continue;
			if (this.merge(path, before, after, snapshot.existing.has(path), false)) changed++;
		}

		if (changed > 0) {
			this.emit();
			if (this.plugin.settings.reviewAutoOpen) {
				const first = this.entries.keys().next();
				if (!first.done) void this.openFile(first.value);
			}
		}
	}

	private async captureToolTarget(
		snapshot: TurnSnapshot,
		input: Record<string, unknown>,
	): Promise<void> {
		const rawPath = this.inputPath(input);
		const path = rawPath ? this.toVaultPath(rawPath) : null;
		if (!path || snapshot.files.has(path)) return;
		const view = this.markdownViewFor(path);
		if (view) {
			snapshot.files.set(path, view.editor.getValue());
			snapshot.existing.add(path);
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		try {
			snapshot.files.set(path, await this.app.vault.read(file));
			snapshot.existing.add(path);
		} catch {
			/* unreadable */
		}
	}

	private reverseChain(after: string | null, patches: string[]): string | null {
		if (after === null) return null;
		let before = after;
		for (let i = patches.length - 1; i >= 0; i--) {
			const next = reverseApplyPatch(before, patches[i]);
			if (next === null) return null;
			before = next;
		}
		return before;
	}

	private merge(
		path: string,
		before: string,
		after: string,
		existed: boolean,
		missing: boolean,
	): boolean {
		// Guard very large files: the overlay would be unusable and expensive.
		if (Math.max(before.length, after.length) > 1_500_000) return false;
		const existing = this.entries.get(path);
		if (existing) {
			// Fold user edits made between turns into the baseline first, so a
			// later turn cannot turn them into fake "agent" changes.
			this.syncUserEdit(existing, before);
			existing.live = after;
			existing.deleted = missing;
			existing.groups = buildChangeGroups(existing.baseline, after);
			if (existing.groups.length === 0) this.removeEntry(path);
			else this.refresh(path);
		} else {
			const groups = buildChangeGroups(before, after);
			if (groups.length === 0) return false;
			this.entries.set(path, {
				file: path,
				baseline: before,
				live: after,
				groups,
				createdAt: Date.now(),
				created: !existed,
				deleted: missing,
			});
			this.refresh(path);
		}
		this.emit();
		return true;
	}

	/**
	 * Picks the best "after" text for a turn: an open editor that already
	 * changed wins (covers unsaved user edits), otherwise the disk state (the
	 * editor may not have reloaded the agent's external write yet).
	 */
	private async readAfter(before: string, path: string): Promise<string | null> {
		const view = this.markdownViewFor(path);
		const editorText = view?.editor.getValue();
		const disk = await this.readDisk(path);
		if (editorText !== undefined && editorText !== before) return editorText;
		return disk;
	}

	// -------------------------------------------------------------------------
	// Review actions
	// -------------------------------------------------------------------------

	async acceptGroup(file: string, id: string): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		const current = await this.currentText(entry);
		this.syncUserEdit(entry, current);
		const group = entry.groups.find((candidate) => candidate.id === id);
		if (!group) {
			this.refresh(file);
			return;
		}
		entry.baseline = acceptGroups(entry.baseline, [group]);
		this.recompute(entry, current);
	}

	async revertGroup(file: string, id: string): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		const current = await this.currentText(entry);
		this.syncUserEdit(entry, current);
		const group = entry.groups.find((candidate) => candidate.id === id);
		if (!group) {
			this.refresh(file);
			return;
		}
		const next = revertGroups(current, [group]);
		await this.writeText(entry, next, [
			{ from: group.curStart, to: group.curEnd, insert: group.oldText },
		]);
		this.recompute(entry, next);
	}

	async acceptLine(file: string, line: number): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		const current = await this.currentText(entry);
		this.syncUserEdit(entry, current);
		const groups = groupsForLine(entry.groups, line);
		if (groups.length === 0) return;
		entry.baseline = acceptGroups(entry.baseline, groups);
		this.recompute(entry, current);
	}

	async revertLine(file: string, line: number): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		const current = await this.currentText(entry);
		this.syncUserEdit(entry, current);
		const groups = groupsForLine(entry.groups, line);
		if (groups.length === 0) return;
		const next = revertGroups(current, groups);
		const changes = groups
			.slice()
			.sort((a, b) => a.curStart - b.curStart || a.baseStart - b.baseStart)
			.map((group) => ({
				from: group.curStart,
				to: group.curEnd,
				insert: group.oldText,
			}));
		await this.writeText(entry, next, changes);
		this.recompute(entry, next);
	}

	async acceptAll(file: string): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		const current = await this.currentText(entry);
		entry.baseline = current;
		this.removeEntry(file);
	}

	async revertAll(file: string): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		const current = await this.currentText(entry);
		this.syncUserEdit(entry, current);
		// Reverting only the tracked groups keeps manual edits the user made
		// after the agent turn (instead of restoring the whole old file).
		const next = revertGroups(current, entry.groups);
		await this.writeText(entry, next, null, entry.created);
		this.removeEntry(file);
	}

	/** Reverts every pending file (used by the review menu). */
	async revertEverything(): Promise<void> {
		for (const file of [...this.entries.keys()]) {
			await this.revertAll(file);
		}
	}

	/** Accepts every pending file. */
	acceptEverything(): void {
		this.entries.clear();
		this.clearAllDecorations();
		this.emit();
	}

	private recompute(entry: ReviewEntry, current: string): void {
		entry.live = current;
		entry.deleted = false;
		entry.groups = buildChangeGroups(entry.baseline, current);
		if (entry.groups.length === 0) {
			this.removeEntry(entry.file);
			return;
		}
		this.refresh(entry.file);
		this.emit();
	}

	/**
	 * Folds manual edits into the baseline so they are never reported as agent
	 * changes. Existing agent groups are kept and shifted through the edit.
	 * Pure insertions (e.g. an inserted line) keep their marker even when the
	 * user edits the inserted text — the whole inserted span stays reviewable.
	 */
	private syncUserEdit(entry: ReviewEntry, text: string): void {
		if (text === entry.live) return;
		const manual = buildChangeGroups(entry.live, text);
		const kept: ChangeGroup[] = [];
		for (const group of entry.groups) {
			const start = mapPosition(group.curStart, manual);
			const end = mapPosition(group.curEnd, manual);
			const newText = text.slice(start, end);
			if (!group.oldText && !newText) continue;
			kept.push({ ...group, curStart: start, curEnd: end, newText });
		}
		const baseline = revertGroups(text, kept);
		entry.baseline = baseline;
		entry.live = text;
		entry.deleted = false;
		entry.groups = buildChangeGroups(baseline, text);
	}

	private async currentText(entry: ReviewEntry): Promise<string> {
		const view = this.markdownViewFor(entry.file);
		if (view) return view.editor.getValue();
		const disk = await this.readDisk(entry.file);
		if (disk !== null) return disk;
		return entry.deleted ? "" : entry.live;
	}

	private async writeText(
		entry: ReviewEntry,
		next: string,
		changes: Array<{ from: number; to: number; insert: string }> | null,
		deleteIfCreated = false,
	): Promise<void> {
		const target = this.app.vault.getAbstractFileByPath(entry.file);
		if (deleteIfCreated && next === "" && entry.created) {
			if (target instanceof TFile) {
				try {
					await this.app.vault.trash(target, true);
				} catch {
					await this.app.vault.delete(target);
				}
			}
			return;
		}

		const view = this.markdownViewFor(entry.file);
		const cm = view ? editorViewOf(view) : null;
		if (cm && cm.state.doc.toString() === entry.live) {
			try {
				if (changes && changes.length > 0) {
					const sorted = changes
						.slice()
						.sort((a, b) => a.from - b.from || a.to - b.to);
					cm.dispatch({ changes: sorted });
					if (cm.state.doc.toString() !== next) {
						cm.dispatch({
							changes: { from: 0, to: cm.state.doc.length, insert: next },
						});
					}
				} else {
					cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: next } });
				}
				return;
			} catch {
				/* fall through to the vault API */
			}
		}

		if (target instanceof TFile) {
			await this.app.vault.process(target, () => next);
			return;
		}
		if (next !== "") await this.app.vault.create(entry.file, next);
	}

	private removeEntry(file: string): void {
		this.entries.delete(file);
		this.refreshAttempts.delete(file);
		this.clearForFile(file);
		this.emit();
	}

	private emit(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				/* a listener failed — review state is still valid */
			}
		}
	}

	// -------------------------------------------------------------------------
	// Editor decorations
	// -------------------------------------------------------------------------

	private renderFor(entry: ReviewEntry): ReviewRender {
		const groups: ReviewRenderGroup[] = entry.groups.map((group) => ({
			id: group.id,
			line: group.line,
			curStart: group.curStart,
			curEnd: group.curEnd,
			oldText: group.oldText,
			newText: group.newText,
		}));
		const lineMap = new Map<number, { count: number; add: boolean; del: boolean }>();
		for (const group of entry.groups) {
			const info = lineMap.get(group.line) ?? { count: 0, add: false, del: false };
			info.count++;
			if (group.newText) info.add = true;
			if (group.oldText) info.del = true;
			lineMap.set(group.line, info);
		}
		const lines: ReviewRenderLine[] = [...lineMap.entries()]
			.map(([line, info]): ReviewRenderLine => ({
				line,
				count: info.count,
				kind: info.add && info.del ? "change" : info.add ? "add" : "del",
			}))
			.sort((a, b) => a.line - b.line);

		const file = entry.file;
		const action = (promise: Promise<void>): void => {
			void promise.catch((error) => {
				new Notice(
					`Review failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		};
		return {
			file,
			groups,
			lines,
			onAcceptGroup: (id) => action(this.acceptGroup(file, id)),
			onRevertGroup: (id) => action(this.revertGroup(file, id)),
			onAcceptLine: (line) => action(this.acceptLine(file, line)),
			onRevertLine: (line) => action(this.revertLine(file, line)),
			onAcceptAll: () => action(this.acceptAll(file)),
			onRevertAll: () => action(this.revertAll(file)),
			onDocChanged: () => this.scheduleRefresh(file),
		};
	}

	private refresh(file: string): void {
		const entry = this.entries.get(file);
		const views = this.markdownViewsFor(file);
		if (!entry) {
			for (const view of views) {
				const cm = editorViewOf(view);
				if (cm) clearReview(cm);
			}
			return;
		}

		let stale = false;
		let applied = false;
		for (const view of views) {
			const cm = editorViewOf(view);
			if (!cm) continue;
			const docText = cm.state.doc.toString();
			if (docText !== entry.live) {
				if (docText === entry.baseline && entry.live !== entry.baseline) {
					// Obsidian has not reloaded the agent's write / the new file
					// is still empty in the editor.
					stale = true;
					continue;
				}
				this.syncUserEdit(entry, docText);
				if (entry.groups.length === 0) {
					this.removeEntry(file);
					return;
				}
			}
			applyReview(cm, this.renderFor(entry));
			applied = true;
			this.refreshAttempts.delete(file);
		}

		// A freshly opened file (especially one the agent just created) can
		// briefly exist as a view without an editor / with an empty document.
		// Retry until the editor is ready instead of silently dropping markers.
		if (!applied && views.length > 0) stale = true;
		if (stale) {
			const attempts = (this.refreshAttempts.get(file) ?? 0) + 1;
			if (attempts <= 20) {
				this.refreshAttempts.set(file, attempts);
				window.setTimeout(() => {
					if (!this.disposed && this.entries.has(file)) this.refresh(file);
				}, 250);
			}
		}
	}

	private refreshAll(): void {
		for (const path of this.entries.keys()) this.refresh(path);
		for (const view of this.openMarkdownViews()) {
			const path = view.file?.path;
			if (!path || this.entries.has(path)) continue;
			const cm = editorViewOf(view);
			if (cm) clearReview(cm);
		}
	}

	private scheduleRefresh(path?: string): void {
		if (path) {
			this.pendingPaths.add(path);
			this.refreshAttempts.delete(path);
		} else {
			this.pendingAll = true;
			this.refreshAttempts.clear();
		}
		if (this.refreshTimer !== null) return;
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			const paths = [...this.pendingPaths];
			this.pendingPaths.clear();
			if (this.pendingAll) {
				this.pendingAll = false;
				this.refreshAll();
			}
			for (const pending of paths) this.refresh(pending);
		}, 80);
	}

	private clearForFile(file: string): void {
		for (const view of this.markdownViewsFor(file)) {
			const cm = editorViewOf(view);
			if (cm) clearReview(cm);
		}
	}

	private clearAllDecorations(): void {
		for (const view of this.openMarkdownViews()) {
			const cm = editorViewOf(view);
			if (cm) clearReview(cm);
		}
	}

	// -------------------------------------------------------------------------
	// Vault helpers
	// -------------------------------------------------------------------------

	private openMarkdownViews(): MarkdownView[] {
		return this.app.workspace
			.getLeavesOfType("markdown")
			.map((leaf) => leaf.view)
			.filter((view): view is MarkdownView => view instanceof MarkdownView);
	}

	private markdownViewsFor(file: string): MarkdownView[] {
		return this.openMarkdownViews().filter((view) => view.file?.path === file);
	}

	private markdownViewFor(file: string): MarkdownView | null {
		return this.markdownViewsFor(file)[0] ?? null;
	}

	private async readDisk(file: string): Promise<string | null> {
		const target = this.app.vault.getAbstractFileByPath(file);
		if (!(target instanceof TFile)) return null;
		try {
			return await this.app.vault.read(target);
		} catch {
			return null;
		}
	}

	private inputPath(input: Record<string, unknown>): string | null {
		for (const key of ["path", "file", "filePath", "filename"]) {
			const value = input[key];
			if (typeof value === "string" && value) return value;
		}
		return null;
	}

	/** Accepts absolute paths inside the vault and plain vault-relative paths. */
	private toVaultPath(raw: string): string | null {
		if (!raw) return null;
		let path = raw.replace(/\\/g, "/");
		const root = this.plugin.vaultDir().replace(/\\/g, "/").replace(/\/+$/, "");
		if (root) {
			const lowerRoot = root.toLowerCase();
			if (path.toLowerCase().startsWith(`${lowerRoot}/`)) {
				path = path.slice(root.length + 1);
			} else if (path.toLowerCase() === lowerRoot) {
				return null;
			}
		}
		path = path.replace(/^\.?\//, "");
		if (/^[a-zA-Z]:\//.test(path) || path.startsWith("/")) return null;
		return path || null;
	}

	private async syncExternal(file: string): Promise<void> {
		const entry = this.entries.get(file);
		if (!entry) return;
		if (this.markdownViewFor(file)) {
			this.refresh(file);
			return;
		}
		const text = await this.readDisk(file);
		if (text === null) {
			entry.live = "";
			entry.deleted = true;
			entry.groups = buildChangeGroups(entry.baseline, "");
		} else if (text !== entry.live) {
			this.syncUserEdit(entry, text);
		}
		if (entry.groups.length === 0) {
			this.removeEntry(file);
			return;
		}
		this.refresh(file);
		this.emit();
	}

	private onFileDeleted(file: string): void {
		const entry = this.entries.get(file);
		if (!entry) return;
		entry.deleted = true;
		entry.live = "";
		entry.groups = buildChangeGroups(entry.baseline, "");
		this.emit();
	}

	private onFileRenamed(oldPath: string, newPath: string): void {
		const entry = this.entries.get(oldPath);
		if (!entry) return;
		this.entries.delete(oldPath);
		entry.file = newPath;
		this.entries.set(newPath, entry);
		this.clearForFile(oldPath);
		this.refresh(newPath);
		this.emit();
	}

	private async openFile(file: string): Promise<void> {
		const target = this.app.vault.getAbstractFileByPath(file);
		if (target instanceof TFile) {
			await this.app.workspace.getLeaf(false).openFile(target);
		}
	}

	dispose(): void {
		this.disposed = true;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.clearAllDecorations();
		this.entries.clear();
		this.snapshots.clear();
		this.listeners.clear();
	}
}

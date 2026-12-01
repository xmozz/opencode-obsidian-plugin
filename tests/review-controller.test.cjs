const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const load = require("./ts-loader.cjs");
const { createPatch } = require("diff");

// ---------------------------------------------------------------------------
// Minimal Obsidian / CodeMirror mocks: the controller logic is exercised with
// an in-memory vault and no open editor views (decoration rendering is tested
// manually in the real app).
// ---------------------------------------------------------------------------
const notices = [];

class TFile {
	constructor(filePath) {
		this.path = filePath;
	}
}

class MarkdownView {}

class Notice {
	constructor(message) {
		notices.push(message);
	}
}

const obsidianMock = { TFile, MarkdownView, Notice };
const editorDecorMock = {
	applyReview() {},
	clearReview() {},
};

const reviewDir = path.resolve(__dirname, "..", "src", "review");
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === "obsidian") return obsidianMock;
	if (
		parent &&
		typeof parent.filename === "string" &&
		path.dirname(parent.filename) === reviewDir
	) {
		if (request === "./editor-decorations") return editorDecorMock;
		if (request === "./diff") return load("src/review/diff.ts");
	}
	return originalLoad.call(this, request, parent, isMain);
};

global.document = { body: { classList: { toggle() {} } } };
global.window = {
	setTimeout(fn) {
		fn();
		return 0;
	},
	clearTimeout() {},
};

const { ReviewController } = load("src/review/review-store.ts");

function makeHarness(initialFiles = {}) {
	const files = new Map(Object.entries(initialFiles));
	const vault = {
		on() {
			return {};
		},
		getAbstractFileByPath(filePath) {
			return files.has(filePath) ? new TFile(filePath) : null;
		},
		async read(file) {
			return files.get(file.path);
		},
		async process(file, fn) {
			const next = fn(files.get(file.path));
			files.set(file.path, next);
			return next;
		},
		async create(filePath, data) {
			files.set(filePath, data);
		},
		async trash(file) {
			files.delete(file.path);
		},
		async delete(file) {
			files.delete(file.path);
		},
	};
	const app = {
		workspace: {
			on() {
				return {};
			},
			getLeavesOfType() {
				return [];
			},
			getLeaf() {
				return { openFile: async () => {} };
			},
		},
		vault,
	};
	const plugin = {
		app,
		settings: {
			reviewChanges: true,
			reviewAlwaysShowButtons: false,
			reviewAutoOpen: false,
		},
		registerEvent() {},
		vaultDir() {
			return "C:/Vault";
		},
	};
	const controller = new ReviewController(plugin);
	return { controller, files, vault };
}

test("snapshot -> patch -> finalize -> accept one group -> revert another", async () => {
	const before = "alpha\nbeta\ngamma\n";
	const after = "alpha\nBETA\ngamma\ndelta\n";
	const { controller, files } = makeHarness({ "Note.md": before });

	await controller.beforePrompt("s1", ["Note.md"]);
	files.set("Note.md", after);
	controller.noteToolName("s1", "t1", "edit");
	controller.noteToolInput("s1", "t1", { path: "C:/Vault/Note.md" });
	controller.noteToolResult("s1", "t1", {
		files: [{ file: "C:/Vault/Note.md", patch: createPatch("Note.md", before, after) }],
	});
	await controller.finalizeTurn("s1");

	let pending = controller.pending();
	assert.equal(pending.length, 1);
	assert.equal(pending[0].file, "Note.md");
	assert.equal(pending[0].count, 2);

	// Accept the word replacement, revert the appended line.
	const entry = controller["entries"].get("Note.md");
	const groups = entry.groups;
	assert.equal(groups[0].oldText, "beta");
	assert.equal(groups[0].newText, "BETA");

	await controller.acceptGroup("Note.md", groups[0].id);
	assert.equal(controller.pending()[0].count, 1);

	const remaining = controller["entries"].get("Note.md").groups[0];
	await controller.revertGroup("Note.md", remaining.id);
	assert.equal(files.get("Note.md"), "alpha\nBETA\ngamma\n");
	assert.equal(controller.pending().length, 0);
});

test("revertAll restores the exact pre-turn text", async () => {
	const before = "one\nold\nthree\n";
	const after = "one\nnew value\nthree\n";
	const { controller, files } = makeHarness({ "Note.md": before });
	await controller.beforePrompt("s2", ["Note.md"]);
	files.set("Note.md", after);
	controller.noteToolResult("s2", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", before, after) }],
	});
	await controller.finalizeTurn("s2");
	assert.equal(controller.pending().length, 1);
	await controller.revertAll("Note.md");
	assert.equal(files.get("Note.md"), before);
	assert.equal(controller.pending().length, 0);
});

test("a brand-new file is reviewed as insertions and revertAll deletes it", async () => {
	const { controller, files } = makeHarness({});
	await controller.beforePrompt("s3", []);
	files.set("New.md", "# Title\n\nBody\n");
	controller.noteToolResult("s3", "t1", {
		files: [{ file: "New.md", patch: "@@ -0,0 +1,3 @@\n+# Title\n+\n+Body", created: true }],
	});
	await controller.finalizeTurn("s3");

	const pending = controller.pending();
	assert.equal(pending.length, 1);
	assert.equal(pending[0].count >= 1, true);
	const entry = controller["entries"].get("New.md");
	assert.equal(entry.baseline, "");
	assert.equal(entry.created, true);

	await controller.revertAll("New.md");
	assert.equal(files.has("New.md"), false);
	assert.equal(controller.pending().length, 0);
});

test("unopened files are reconstructed through the tool patch", async () => {
	const before = "first\nsecond\n";
	const after = "first\nsecond changed\n";
	const { controller, files } = makeHarness({ "Other.md": before });
	await controller.beforePrompt("s4", []); // no snapshots at all
	files.set("Other.md", after);
	controller.noteToolResult("s4", "t1", {
		files: [{ file: "C:/Vault/Other.md", patch: createPatch("Other.md", before, after) }],
	});
	await controller.finalizeTurn("s4");
	assert.equal(controller.pending().length, 1);
	await controller.revertAll("Other.md");
	assert.equal(files.get("Other.md"), before);
});

test("manual edits after finalize are not reported as agent changes", async () => {
	const before = "alpha\nbeta\ngamma\n";
	const after = "alpha\nBETA\ngamma\n";
	const { controller, files } = makeHarness({ "Note.md": before });
	await controller.beforePrompt("s6", ["Note.md"]);
	files.set("Note.md", after);
	controller.noteToolResult("s6", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", before, after) }],
	});
	await controller.finalizeTurn("s6");

	const agentGroup = controller["entries"].get("Note.md").groups[0];
	// The user edits the same line after the agent finished.
	files.set("Note.md", "alpha\nBETA\ngamma\nuser tail\n");
	await controller.revertGroup("Note.md", agentGroup.id);

	assert.equal(files.get("Note.md"), "alpha\nbeta\ngamma\nuser tail\n");
	assert.equal(controller.pending().length, 0);
});

test("manual edits elsewhere on the same line survive reverting an agent change", async () => {
	const before = "a b c\n";
	const after = "a X c\n";
	const { controller, files } = makeHarness({ "Note.md": before });
	await controller.beforePrompt("s7", ["Note.md"]);
	files.set("Note.md", after);
	controller.noteToolResult("s7", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", before, after) }],
	});
	await controller.finalizeTurn("s7");

	const agentGroup = controller["entries"].get("Note.md").groups[0];
	files.set("Note.md", "a X C\n"); // user changes c -> C
	await controller.revertGroup("Note.md", agentGroup.id);
	assert.equal(files.get("Note.md"), "a b C\n");
});

test("an inserted line keeps its marker when the user edits that line", async () => {
	const before = "keep\n";
	const after = "keep\nAgent inserted line\n";
	const { controller, files } = makeHarness({ "Note.md": before });
	await controller.beforePrompt("s10", ["Note.md"]);
	files.set("Note.md", after);
	controller.noteToolResult("s10", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", before, after) }],
	});
	await controller.finalizeTurn("s10");
	const entry = controller["entries"].get("Note.md");
	assert.equal(entry.groups.length, 1);

	// Edit the inserted line manually: the review marker must stay.
	controller["syncUserEdit"](entry, "keep\nAgent inserted line edited\n");
	const pending = controller.pending();
	assert.equal(pending.length, 1);
	assert.equal(pending[0].count, 1);
	assert.equal(controller["entries"].get("Note.md").groups[0].oldText, "");
	assert.equal(
		controller["entries"].get("Note.md").groups[0].newText,
		"Agent inserted line edited\n",
	);

	await controller.revertAll("Note.md");
	assert.equal(files.get("Note.md"), "keep\n");
});

test("an agent-replaced line keeps its marker when the user edits it", async () => {
	const before = "SHELL_LINE_TO_REPLACE\n";
	const after = "This line was changed by a shell command.\n";
	const { controller, files } = makeHarness({ "Note.md": before });
	await controller.beforePrompt("s11", ["Note.md"]);
	files.set("Note.md", after);
	controller.noteToolResult("s11", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", before, after) }],
	});
	await controller.finalizeTurn("s11");
	const entry = controller["entries"].get("Note.md");

	const edited = "This line is changed by a shell command.\n";
	controller["syncUserEdit"](entry, edited);
	const pending = controller.pending();
	assert.equal(pending.length, 1);
	assert.equal(pending[0].count, 1);
	const group = controller["entries"].get("Note.md").groups[0];
	assert.equal(group.oldText, "SHELL_LINE_TO_REPLACE");
	assert.equal(group.newText, "This line is changed by a shell command.");

	await controller.revertAll("Note.md");
	assert.equal(files.get("Note.md"), before);
});

test("user edits before a second agent turn stay out of the new review", async () => {
	const before = "alpha\nbeta\ngamma\n";
	const first = "alpha\nBETA\ngamma\n";
	const { controller, files } = makeHarness({ "Note.md": before });
	await controller.beforePrompt("s8", ["Note.md"]);
	files.set("Note.md", first);
	controller.noteToolResult("s8", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", before, first) }],
	});
	await controller.finalizeTurn("s8");

	// User appends a line, then the agent edits beta again in a second turn.
	const userState = `${first}user line\n`;
	files.set("Note.md", userState);
	await controller.beforePrompt("s9", ["Note.md"]);
	const second = "alpha\nBETA2\ngamma\nuser line\n";
	files.set("Note.md", second);
	controller.noteToolResult("s9", "t1", {
		files: [{ file: "Note.md", patch: createPatch("Note.md", userState, second) }],
	});
	await controller.finalizeTurn("s9");

	const pending = controller.pending();
	assert.equal(pending.length, 1);
	assert.equal(pending[0].count, 1);
	await controller.revertAll("Note.md");
	// Both agent turns revert; the user's line survives.
	assert.equal(files.get("Note.md"), "alpha\nbeta\ngamma\nuser line\n");
});

test("acceptAll keeps the file and clears the review", async () => {
	const before = "a\nb\nc\n";
	const after = "a\nB\nc\n";
	const { controller, files } = makeHarness({ "Keep.md": before });
	await controller.beforePrompt("s5", ["Keep.md"]);
	files.set("Keep.md", after);
	controller.noteToolResult("s5", "t1", {
		files: [{ file: "Keep.md", patch: createPatch("Keep.md", before, after) }],
	});
	await controller.finalizeTurn("s5");
	await controller.acceptAll("Keep.md");
	assert.equal(files.get("Keep.md"), after);
	assert.equal(controller.pending().length, 0);
});

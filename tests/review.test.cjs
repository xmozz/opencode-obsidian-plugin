const test = require("node:test");
const assert = require("node:assert/strict");
const load = require("./ts-loader.cjs");

const {
	buildChangeGroups,
	acceptGroups,
	revertGroups,
	groupsForLine,
	reverseApplyPatch,
} = load("src/review/diff.ts");

function texts(groups) {
	return groups.map((g) => ({ old: g.oldText, new: g.newText, line: g.line }));
}

test("single word replacement inside a line", () => {
	const groups = buildChangeGroups("The quick brown fox\n", "The slow brown fox\n");
	assert.deepEqual(texts(groups), [{ old: "quick", new: "slow", line: 0 }]);
});

test("multiple changes in the same line are separate groups", () => {
	const groups = buildChangeGroups("a b c d\n", "a X c Y\n");
	assert.equal(groups.length, 2);
	assert.deepEqual(texts(groups), [
		{ old: "b", new: "X", line: 0 },
		{ old: "d", new: "Y", line: 0 },
	]);
	assert.equal(groupsForLine(groups, 0).length, 2);
});

test("pure insertion and deletion", () => {
	assert.deepEqual(texts(buildChangeGroups("hello\n", "hello world\n")), [
		{ old: "", new: " world", line: 0 },
	]);
	assert.deepEqual(texts(buildChangeGroups("hello world\n", "hello\n")), [
		{ old: " world", new: "", line: 0 },
	]);
});

test("deleted and inserted whole lines keep their newlines", () => {
	const removed = buildChangeGroups("a\nb\nc\n", "a\nc\n");
	assert.equal(removed.length, 1);
	assert.equal(removed[0].oldText, "b\n");
	assert.equal(removed[0].newText, "");

	const inserted = buildChangeGroups("a\nc\n", "a\nb\nc\n");
	assert.equal(inserted.length, 1);
	assert.equal(inserted[0].newText, "b\n");
});

test("a completely rewritten line collapses into one replacement group", () => {
	const groups = buildChangeGroups(
		"An old line that will disappear\n",
		"Something completely different here\n",
	);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].oldText, "An old line that will disappear");
	assert.equal(groups[0].newText, "Something completely different here");
});

test("a collapsed whole-line replacement keeps an EOF newline difference", () => {
	const before = "An old line that will disappear\n";
	const after = "Something completely different here";
	const groups = buildChangeGroups(before, after);
	assert.equal(groups.length, 1);
	assert.equal(revertGroups(after, groups), before);
});

test("a deleted line and its adjacent blank line are one group", () => {
	const before = "# H\n\nKeep\n\nDelete me.\n\nAnother\n";
	const after = "# H\n\nKeep\nInserted\n\nAnother\n";
	const groups = buildChangeGroups(before, after);
	const deleted = groups.filter((group) => group.newText === "");
	assert.equal(deleted.length, 1);
	assert.equal(deleted[0].oldText, "Delete me.\n\n");
	assert.equal(revertGroups(after, groups), before);
});

test("multi-line change is split per line", () => {
	const groups = buildChangeGroups("a\nb\nc\n", "a\nX\nY\nc\n");
	assert.deepEqual(texts(groups), [
		{ old: "b", new: "X", line: 1 },
		{ old: "", new: "Y\n", line: 2 },
	]);
});

test("accepting one group leaves the other pending", () => {
	const baseline = "a b c d\n";
	const current = "a X c Y\n";
	let groups = buildChangeGroups(baseline, current);
	const accepted = acceptGroups(baseline, [groups[0]]);
	groups = buildChangeGroups(accepted, current);
	assert.deepEqual(texts(groups), [{ old: "d", new: "Y", line: 0 }]);
});

test("reverting one group restores only that change", () => {
	const baseline = "a b c d\n";
	const current = "a X c Y\n";
	const groups = buildChangeGroups(baseline, current);
	const reverted = revertGroups(current, [groups[0]]);
	assert.equal(reverted, "a b c Y\n");
	assert.deepEqual(texts(buildChangeGroups(baseline, reverted)), [
		{ old: "d", new: "Y", line: 0 },
	]);
});

test("accepting a whole line keeps other lines pending", () => {
	const baseline = "one\nold\nthree\n";
	const current = "one\nnew\nthree\n";
	let groups = buildChangeGroups(baseline, current);
	assert.equal(groups[0].line, 1);
	const accepted = acceptGroups(baseline, groupsForLine(groups, 1));
	groups = buildChangeGroups(accepted, current);
	assert.equal(groups.length, 0);
});

test("reverting a whole line restores that line only", () => {
	const baseline = "one\nold\nthree\n";
	const current = "one\nnew value\nthree\n";
	const groups = buildChangeGroups(baseline, current);
	const reverted = revertGroups(current, groupsForLine(groups, 1));
	assert.equal(reverted, baseline);
});

test("new file (empty baseline) is all insertions", () => {
	const groups = buildChangeGroups("", "# Title\n\nBody\n");
	assert.ok(groups.length >= 1);
	assert.ok(groups.every((g) => g.oldText === ""));
	const reverted = revertGroups("# Title\n\nBody\n", groups);
	assert.equal(reverted, "");
});

test("reverseApplyPatch reconstructs the before text", () => {
	const before = "alpha\nbeta\ngamma\n";
	const after = "alpha\nBETA\ngamma\ndelta\n";
	const patch = [
		"@@ -2,1 +2,1 @@",
		"-beta",
		"+BETA",
		"@@ -3,1 +3,2 @@",
		" gamma",
		"+delta",
	].join("\n");
	assert.equal(reverseApplyPatch(after, patch), before);
});

test("reverseApplyPatch rejects a mismatching patch", () => {
	assert.equal(reverseApplyPatch("something else\n", "@@ -1,1 +1,1 @@\n-a\n+b"), null);
});

test("reverseApplyPatch keeps CRLF line endings", () => {
	const before = "alpha\r\nbeta\r\n";
	const after = "alpha\r\nBETA\r\n";
	const patch = "@@ -2,1 +2,1 @@\n-beta\n+BETA";
	assert.equal(reverseApplyPatch(after, patch), before);
});

test("multiple deleted lines revert in the original order", () => {
	const baseline = "a\nb\nc\nd\n";
	const current = "a\nd\n";
	const groups = buildChangeGroups(baseline, current);
	assert.equal(groups.length, 2);
	assert.equal(revertGroups(current, groups), baseline);
	assert.equal(acceptGroups(baseline, groups), current);
});

test("reverseApplyPatch handles a real generated multi-hunk patch", () => {
	const { createPatch } = require("diff");
	const before = "line1\nline2\nline3\nline4\nline5\n";
	const after = "line1\nline2 changed\nline3\ninserted\nline4\nline5\n";
	const patch = createPatch("note.md", before, after);
	assert.equal(reverseApplyPatch(after, patch), before);
});

test("reverseApplyPatch handles generated pure deletions", () => {
	const { createPatch } = require("diff");
	const before = "a\nb\nc\nd\n";
	const after = "a\nd\n";
	const patch = createPatch("note.md", before, after);
	assert.equal(reverseApplyPatch(after, patch), before);
});

test("reverseApplyPatch handles a change at the end without trailing newline", () => {
	const { createPatch } = require("diff");
	const before = "first\nlast";
	const after = "first\nlast changed";
	const patch = createPatch("note.md", before, after);
	assert.equal(reverseApplyPatch(after, patch), before);
});

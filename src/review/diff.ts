/**
 * Pure text-diff engine for the inline change review.
 *
 * No Obsidian imports: this module is unit-tested directly with node:test.
 *
 * The review model is baseline (what the user has accepted) vs. current
 * (what is on disk / in the editor). A diff yields `ChangeGroup`s which are
 * the unit of accept/revert. A line is just an aggregate of groups.
 */
import { diffArrays, diffWordsWithSpace } from "diff";

export interface ChangeGroup {
	id: string;
	/** Range in the baseline text. */
	baseStart: number;
	baseEnd: number;
	/** Range in the current text. */
	curStart: number;
	curEnd: number;
	oldText: string;
	newText: string;
	/** 0-based line number in the current text (used for line actions). */
	line: number;
}

interface TextLine {
	text: string;
	start: number;
	end: number;
	nextStart: number;
	hasNewline: boolean;
}

interface LineIndex {
	starts: number[];
}

function lineIndex(text: string): LineIndex {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) starts.push(i + 1);
	}
	return { starts };
}

function lineAt(index: LineIndex, pos: number): number {
	const starts = index.starts;
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (starts[mid] <= pos) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

function toLines(text: string): TextLine[] {
	const out: TextLine[] = [];
	let start = 0;
	for (;;) {
		const nl = text.indexOf("\n", start);
		if (nl < 0) {
			out.push({
				text: text.slice(start),
				start,
				end: text.length,
				nextStart: text.length,
				hasNewline: false,
			});
			return out;
		}
		out.push({
			text: text.slice(start, nl),
			start,
			end: nl,
			nextStart: nl + 1,
			hasNewline: true,
		});
		start = nl + 1;
	}
}

function fnv1a(text: string): string {
	let hash = 2166136261;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36);
}

function groupIdFactory(): (oldText: string, newText: string) => string {
	const seen = new Map<string, number>();
	return (oldText, newText) => {
		const key = `${oldText}\u0000${newText}`;
		const occurrence = seen.get(key) ?? 0;
		seen.set(key, occurrence + 1);
		return `${fnv1a(oldText)}.${fnv1a(newText)}.${occurrence.toString(36)}`;
	};
}

/**
 * Computes the pending changes between the accepted baseline and the current
 * document. Groups never overlap and every group is confined to one line of
 * `current` whenever possible, so line-level actions are unambiguous.
 */
export function buildChangeGroups(baseline: string, current: string): ChangeGroup[] {
	if (baseline === current) return [];
	// A brand-new file: every line (including empty ones) is an insertion.
	// This special case matters because an empty baseline would otherwise match
	// the first empty line of the new file and leave a stray line on revert-all.
	if (baseline === "") {
		const nextId = groupIdFactory();
		const groups: ChangeGroup[] = [];
		const lines = toLines(current);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const newText = line.text + (line.hasNewline ? "\n" : "");
			if (!newText) continue;
			groups.push({
				id: nextId("", newText),
				baseStart: 0,
				baseEnd: 0,
				curStart: line.start,
				curEnd: line.nextStart,
				oldText: "",
				newText,
				line: i,
			});
		}
		return groups;
	}
	// A deleted file: every baseline line is a deletion anchored at the start.
	if (current === "") {
		const nextId = groupIdFactory();
		const groups: ChangeGroup[] = [];
		const lines = toLines(baseline);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const oldText = line.text + (line.hasNewline ? "\n" : "");
			if (!oldText) continue;
			groups.push({
				id: nextId(oldText, ""),
				baseStart: line.start,
				baseEnd: line.nextStart,
				curStart: 0,
				curEnd: 0,
				oldText,
				newText: "",
				line: 0,
			});
		}
		return groups;
	}
	const oldLines = toLines(baseline);
	const newLines = toLines(current);
	const index = lineIndex(current);
	const nextId = groupIdFactory();
	const groups: ChangeGroup[] = [];

	const parts = diffArrays(
		oldLines.map((line) => line.text),
		newLines.map((line) => line.text),
	);

	let oi = 0;
	let ni = 0;
	for (let p = 0; p < parts.length; p++) {
		const part = parts[p];
		if (!part.added && !part.removed) {
			oi += part.value.length;
			ni += part.value.length;
			continue;
		}

		const baseAnchor = oi < oldLines.length ? oldLines[oi].start : baseline.length;
		const curAnchor = ni < newLines.length ? newLines[ni].start : current.length;
		const oldBlock: TextLine[] = [];
		const newBlock: TextLine[] = [];

		while (p < parts.length && (parts[p].added || parts[p].removed)) {
			const change = parts[p];
			if (change.removed) {
				oldBlock.push(...oldLines.slice(oi, oi + change.value.length));
				oi += change.value.length;
			} else {
				newBlock.push(...newLines.slice(ni, ni + change.value.length));
				ni += change.value.length;
			}
			p++;
		}
		p--;

		emitBlock(oldBlock, newBlock, baseAnchor, curAnchor, index, current, nextId, groups);
	}

	return coalesceDeletions(groups);
}

/**
 * A deleted line is sometimes split into its content and a bare newline (for
 * the adjacent empty line). Both sit at the same anchor, so merge them into
 * one group to avoid duplicate per-change buttons for one deleted line.
 */
function coalesceDeletions(groups: ChangeGroup[]): ChangeGroup[] {
	const out: ChangeGroup[] = [];
	for (const group of groups) {
		const prev = out[out.length - 1];
		if (
			prev &&
			!prev.newText &&
			!group.newText &&
			prev.curStart === group.curStart &&
			prev.curEnd === group.curEnd &&
			prev.line === group.line &&
			prev.baseEnd === group.baseStart &&
			(/^\n+$/.test(prev.oldText) || /^\n+$/.test(group.oldText))
		) {
			prev.oldText += group.oldText;
			prev.baseEnd = group.baseEnd;
			continue;
		}
		out.push(group);
	}
	return out;
}

function emitBlock(
	oldBlock: TextLine[],
	newBlock: TextLine[],
	baseAnchor: number,
	curAnchor: number,
	index: LineIndex,
	current: string,
	nextId: (oldText: string, newText: string) => string,
	out: ChangeGroup[],
): void {
	const paired = Math.min(oldBlock.length, newBlock.length);
	for (let i = 0; i < paired; i++) {
		const oldLine = oldBlock[i];
		const newLine = newBlock[i];
		if (oldLine.text === newLine.text) {
			if (oldLine.hasNewline !== newLine.hasNewline) {
				addGroup(
					out,
					nextId,
					oldLine.end,
					oldLine.nextStart,
					newLine.end,
					newLine.nextStart,
					oldLine.hasNewline ? "\n" : "",
					newLine.hasNewline ? "\n" : "",
					lineAt(index, newLine.end),
				);
			}
			continue;
		}
		const collapsed = emitWordChanges(oldLine, newLine, index, nextId, out);
		if (oldLine.hasNewline !== newLine.hasNewline) {
			if (collapsed && out.length > 0) {
				// Fold a trailing-newline difference into the whole-line group so
				// reverting it restores the exact old text at end of file.
				const group = out[out.length - 1];
				group.baseEnd = oldLine.nextStart;
				group.curEnd = newLine.nextStart;
				if (oldLine.hasNewline) group.oldText += "\n";
				if (newLine.hasNewline) group.newText += "\n";
			} else {
				addGroup(
					out,
					nextId,
					oldLine.end,
					oldLine.nextStart,
					newLine.end,
					newLine.nextStart,
					oldLine.hasNewline ? "\n" : "",
					newLine.hasNewline ? "\n" : "",
					lineAt(index, newLine.end),
				);
			}
		}
	}

	// Lines that only exist in the old document were deleted. They are anchored
	// at the end of the new block (or at the position where the block vanished).
	const delAnchor = newBlock.length > 0 ? newBlock[newBlock.length - 1].nextStart : curAnchor;
	for (let i = paired; i < oldBlock.length; i++) {
		const line = oldBlock[i];
		const oldText = line.text + (line.hasNewline ? "\n" : "");
		addGroup(
			out,
			nextId,
			line.start,
			line.nextStart,
			delAnchor,
			delAnchor,
			oldText,
			"",
			lineAt(index, delAnchor),
		);
	}

	// Lines that only exist in the new document were inserted.
	const insAnchor = oldBlock.length > 0 ? oldBlock[oldBlock.length - 1].nextStart : baseAnchor;
	for (let i = paired; i < newBlock.length; i++) {
		const line = newBlock[i];
		const newText = line.text + (line.hasNewline ? "\n" : "");
		addGroup(
			out,
			nextId,
			insAnchor,
			insAnchor,
			line.start,
			line.nextStart,
			"",
			newText,
			lineAt(index, line.start),
		);
	}

	void current;
}

function emitWordChanges(
	oldLine: TextLine,
	newLine: TextLine,
	index: LineIndex,
	nextId: (oldText: string, newText: string) => string,
	out: ChangeGroup[],
): boolean {
	const parts = diffWordsWithSpace(oldLine.text, newLine.text);

	// A line that is rewritten from scratch should read as one replacement
	// (one struck-through old line, one inserted new line), not as a word
	// salad with a strike-through on every other word.
	if (isWholeLineReplacement(oldLine.text, newLine.text, parts)) {
		addGroup(
			out,
			nextId,
			oldLine.start,
			oldLine.end,
			newLine.start,
			newLine.end,
			oldLine.text,
			newLine.text,
			lineAt(index, newLine.start),
		);
		return true;
	}

	let oldPos = oldLine.start;
	let newPos = newLine.start;
	let active = false;
	let oldStart = 0;
	let newStart = 0;
	let oldText = "";
	let newText = "";

	const flush = (): void => {
		if (!active) return;
		active = false;
		if (oldText === newText && oldStart === newStart) return;
		addGroup(
			out,
			nextId,
			oldStart,
			oldStart + oldText.length,
			newStart,
			newStart + newText.length,
			oldText,
			newText,
			lineAt(index, newStart),
		);
		oldText = "";
		newText = "";
	};

	for (const part of parts) {
		if (!part.added && !part.removed) {
			flush();
			oldPos += part.value.length;
			newPos += part.value.length;
			continue;
		}
		if (!active) {
			active = true;
			oldStart = oldPos;
			newStart = newPos;
		}
		if (part.removed) {
			oldText += part.value;
			oldPos += part.value.length;
		} else {
			newText += part.value;
			newPos += part.value.length;
		}
	}
	flush();
	return false;
}

/**
 * True when two lines share too little text to be usefully word-diffed.
 * Pure insertions/deletions are already one group and never need collapsing.
 */
function isWholeLineReplacement(
	oldText: string,
	newText: string,
	parts: Array<{ value: string; added?: boolean; removed?: boolean }>,
): boolean {
	if (!oldText || !newText) return false;
	const maxLength = Math.max(oldText.length, newText.length);
	if (maxLength === 0) return false;
	let unchanged = 0;
	let groupCount = 0;
	let active = false;
	for (const part of parts) {
		if (!part.added && !part.removed) {
			unchanged += part.value.length;
			active = false;
			continue;
		}
		if (!active) {
			groupCount++;
			active = true;
		}
	}
	// A single changed span is already one readable replacement; collapsing
	// would only hide which part of the line was inserted.
	return groupCount >= 2 && unchanged / maxLength < 0.5;
}

function addGroup(
	out: ChangeGroup[],
	nextId: (oldText: string, newText: string) => string,
	baseStart: number,
	baseEnd: number,
	curStart: number,
	curEnd: number,
	oldText: string,
	newText: string,
	line: number,
): void {
	if (baseStart === baseEnd && curStart === curEnd) return;
	if (oldText === newText && baseStart === baseEnd && curStart === curEnd) return;
	out.push({
		id: nextId(oldText, newText),
		baseStart,
		baseEnd,
		curStart,
		curEnd,
		oldText,
		newText,
		line: Math.max(0, line),
	});
}

/** Applies accept operations to a baseline text (single or many groups). */
export function acceptGroups(baseline: string, groups: ChangeGroup[]): string {
	const sorted = [...groups].sort(
		(a, b) =>
			b.baseStart - a.baseStart ||
			b.baseEnd - a.baseEnd ||
			b.curStart - a.curStart,
	);
	let result = baseline;
	let lastStart = Number.POSITIVE_INFINITY;
	for (const group of sorted) {
		if (group.baseEnd > lastStart) continue;
		result = result.slice(0, group.baseStart) + group.newText + result.slice(group.baseEnd);
		lastStart = group.baseStart;
	}
	return result;
}

/** Applies revert operations to a current text (single or many groups). */
export function revertGroups(current: string, groups: ChangeGroup[]): string {
	const sorted = [...groups].sort(
		(a, b) =>
			b.curStart - a.curStart ||
			b.curEnd - a.curEnd ||
			b.baseStart - a.baseStart,
	);
	let result = current;
	let lastStart = Number.POSITIVE_INFINITY;
	for (const group of sorted) {
		if (group.curEnd > lastStart) continue;
		result = result.slice(0, group.curStart) + group.oldText + result.slice(group.curEnd);
		lastStart = group.curStart;
	}
	return result;
}

/** Finds a group by id, falling back to its old/new text (robust after shifts). */
export function findGroup(groups: ChangeGroup[], id: string): ChangeGroup | undefined {
	return groups.find((group) => group.id === id);
}

/** Groups that belong to the given 0-based line, in document order. */
export function groupsForLine(groups: ChangeGroup[], line: number): ChangeGroup[] {
	return groups.filter((group) => group.line === line);
}

interface PatchHunk {
	newStart: number;
	newCount: number;
	newLines: string[];
	oldLines: string[];
}

function parsePatchHunks(patch: string): PatchHunk[] {
	const hunks: PatchHunk[] = [];
	let current: PatchHunk | null = null;
	const rows = patch.split(/\r?\n/);
	// A trailing newline in the patch is not an empty context line.
	if (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
	for (const raw of rows) {
		const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
		if (header) {
			if (current) hunks.push(current);
			current = {
				newStart: Number(header[3]),
				newCount: header[4] === undefined ? 1 : Number(header[4]),
				newLines: [],
				oldLines: [],
			};
			continue;
		}
		if (!current) continue;
		if (raw.startsWith("\\")) continue;
		if (raw.startsWith("+")) {
			current.newLines.push(raw.slice(1));
			continue;
		}
		if (raw.startsWith("-")) {
			current.oldLines.push(raw.slice(1));
			continue;
		}
		if (raw.startsWith(" ")) {
			current.newLines.push(raw.slice(1));
			current.oldLines.push(raw.slice(1));
			continue;
		}
		if (raw === "") {
			current.newLines.push("");
			current.oldLines.push("");
		}
	}
	if (current) hunks.push(current);
	return hunks;
}

/**
 * Reconstructs the "before" text by reverse-applying a unified diff to the
 * current text. Returns null when the patch does not match the current file
 * (better no review than a wrong baseline).
 */
export function reverseApplyPatch(current: string, patch: string): string | null {
	const hunks = parsePatchHunks(patch);
	if (hunks.length === 0) return null;
	const crlf = current.includes("\r\n");
	const normalized = crlf ? current.replace(/\r\n/g, "\n") : current;
	const lines = normalized.split("\n");

	hunks.sort((a, b) => b.newStart - a.newStart);
	for (const hunk of hunks) {
		const start =
			hunk.newCount === 0
				? hunk.newStart
				: hunk.newStart > 0
					? hunk.newStart - 1
					: 0;
		const actual = lines.slice(start, start + hunk.newLines.length);
		if (actual.length !== hunk.newLines.length) return null;
		if (actual.join("\n") !== hunk.newLines.join("\n")) return null;
		lines.splice(start, hunk.newLines.length, ...hunk.oldLines);
	}

	const result = lines.join("\n");
	return crlf ? result.replace(/\n/g, "\r\n") : result;
}

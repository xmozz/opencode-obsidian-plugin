/**
 * CodeMirror 6 decorations for inline change review.
 *
 * Decorations only exist inside the editor (source / live preview). Obsidian's
 * reading mode renders Markdown through a post processor and never sees them,
 * so review markers can never leak into the reading view or into the file.
 */
import { StateEffect, StateField, type Range } from "@codemirror/state";
import {
	Decoration,
	EditorView,
	WidgetType,
	type DecorationSet,
} from "@codemirror/view";

export type ReviewLineKind = "add" | "del" | "change";

export interface ReviewRenderGroup {
	id: string;
	line: number;
	curStart: number;
	curEnd: number;
	oldText: string;
	newText: string;
}

export interface ReviewRenderLine {
	line: number;
	count: number;
	kind: ReviewLineKind;
}

export interface ReviewRender {
	file: string;
	groups: ReviewRenderGroup[];
	lines: ReviewRenderLine[];
	onAcceptGroup: (id: string) => void;
	onRevertGroup: (id: string) => void;
	onAcceptLine: (line: number) => void;
	onRevertLine: (line: number) => void;
	onAcceptAll: () => void;
	onRevertAll: () => void;
	/** Called after the user changes the document, so review state can resync. */
	onDocChanged?: () => void;
}

const setReviewEffect = StateEffect.define<ReviewRender | null>();

const reviewField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(decorations, transaction) {
		decorations = decorations.map(transaction.changes);
		for (const effect of transaction.effects) {
			if (!effect.is(setReviewEffect)) continue;
			decorations = effect.value
				? buildDecorations(effect.value, transaction.state.doc)
				: Decoration.none;
		}
		return decorations;
	},
	provide: (field) => EditorView.decorations.from(field),
});

/** Shared across plugin reloads so the same field/effect instance is reused. */
const INSTALL_KEY = Symbol.for("opencode-sync.review-cm");

interface InstalledReview {
	effect: typeof setReviewEffect;
	field: typeof reviewField;
	onDocChanged: (() => void) | null;
}

function installedReview(view: EditorView): InstalledReview | undefined {
	const holder = view as unknown as Record<symbol, InstalledReview | undefined>;
	return holder[INSTALL_KEY];
}

function installReview(view: EditorView): InstalledReview {
	const existing = installedReview(view);
	if (existing) return existing;
	const installed: InstalledReview = {
		effect: setReviewEffect,
		field: reviewField,
		onDocChanged: null,
	};
	(view as unknown as Record<symbol, InstalledReview>)[INSTALL_KEY] = installed;
	view.dispatch({
		effects: StateEffect.appendConfig.of([
			reviewField,
			EditorView.updateListener.of((update) => {
				if (!update.docChanged) return;
				installed.onDocChanged?.();
			}),
		]),
	});
	return installed;
}

function dispatchReview(view: EditorView, render: ReviewRender): boolean {
	try {
		const installed = installReview(view);
		installed.onDocChanged = render.onDocChanged ?? null;
		view.dispatch({ effects: installed.effect.of(render) });
		return true;
	} catch {
		return false;
	}
}

/** Applies (or replaces) the review decorations on one editor. */
export function applyReview(view: EditorView, render: ReviewRender): void {
	if (dispatchReview(view, render)) return;
	// Dispatching during an editor update throws; retry right after it.
	window.setTimeout(() => {
		if (dispatchReview(view, render)) return;
	}, 0);
}

/** Removes every review decoration from one editor. */
export function clearReview(view: EditorView): void {
	const installed = installedReview(view);
	if (!installed) return;
	installed.onDocChanged = null;
	try {
		view.dispatch({ effects: installed.effect.of(null) });
	} catch {
		/* Editor gone. */
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function buildDecorations(render: ReviewRender, doc: { length: number; lines: number; line(n: number): { from: number; to: number } }): DecorationSet {
	const ranges: Range<Decoration>[] = [];
	const lineInfo = new Map(render.lines.map((info) => [info.line, info]));

	for (const info of render.lines) {
		if (info.line < 0 || info.line >= doc.lines) continue;
		const line = doc.line(info.line + 1);
		ranges.push(
			Decoration.line({
				class: `ocs-review-line ocs-review-line-${info.kind}`,
			}).range(line.from),
		);
	}

	if (render.groups.length > 0) {
		ranges.push(
			Decoration.widget({
				widget: new SummaryWidget(render),
				block: true,
				side: -1,
			}).range(0),
		);
	}

	for (const group of render.groups) {
		const from = clamp(group.curStart, 0, doc.length);
		const to = clamp(group.curEnd, from, doc.length);
		if (to > from) {
			ranges.push(
				Decoration.mark({ class: "ocs-review-ins" }).range(from, to),
			);
		}
		if (group.oldText) {
			ranges.push(
				Decoration.widget({
					widget: new DeletedTextWidget(group.oldText),
					side: -1,
				}).range(from),
			);
		}
		// Whole-line insert/delete/replace already has line-level buttons. Do
		// not render a second identical pair just because group == line.
		const info = lineInfo.get(group.line);
		const line =
			group.line >= 0 && group.line < doc.lines ? doc.line(group.line + 1) : null;
		const wholeLineOnly =
			info?.count === 1 && line !== null && isWholeLineGroup(group, line, from, to);
		if (!wholeLineOnly) {
			// Keep the action buttons on the visible line when a whole line (with
			// its trailing newline) was inserted.
			const actionsPos =
				group.newText.endsWith("\n") && to > from ? to - 1 : to;
			ranges.push(
				Decoration.widget({
					widget: new GroupActionsWidget(render, group),
					side: 1,
				}).range(actionsPos),
			);
		}
	}

	for (const info of render.lines) {
		if (info.line < 0 || info.line >= doc.lines) continue;
		const line = doc.line(info.line + 1);
		ranges.push(
			Decoration.widget({
				widget: new LineActionsWidget(render, info),
				side: 1,
			}).range(line.to),
		);
	}

	return Decoration.set(ranges, true);
}

function isWholeLineGroup(
	group: ReviewRenderGroup,
	line: { from: number; to: number },
	from: number,
	to: number,
): boolean {
	if (group.oldText && !group.newText) {
		// Full lines are deleted including their newline; they are anchored at
		// the start of the next surviving line. The last line may have no
		// newline, so also accept an empty anchor line.
		return group.oldText.endsWith("\n") || (from === line.from && from === line.to);
	}
	if (!group.oldText && group.newText) {
		// Whole inserted line, with or without a trailing newline.
		return from === line.from && to >= line.to;
	}
	// Collapsed whole-line replacement covers the complete line content (and
	// at end of file possibly its newline).
	return from === line.from && to >= line.to;
}

/** Prevents the editor from moving the cursor when a review button is pressed. */
function stopEditor(event: Event): void {
	event.preventDefault();
	event.stopPropagation();
}

function button(
	label: string,
	title: string,
	className: string,
	onClick: () => void,
): HTMLButtonElement {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = `ocs-review-btn ${className}`;
	btn.textContent = label;
	btn.title = title;
	btn.setAttribute("aria-label", title);
	btn.addEventListener("mousedown", stopEditor);
	btn.addEventListener("click", (event) => {
		stopEditor(event);
		onClick();
	});
	return btn;
}

class DeletedTextWidget extends WidgetType {
	constructor(readonly text: string) {
		super();
	}

	eq(other: DeletedTextWidget): boolean {
		return other.text === this.text;
	}

	toDOM(): HTMLElement {
		const span = document.createElement("span");
		span.className = "ocs-review-del";
		const compact = this.text.replace(/\n/g, " ⏎ ");
		span.textContent = compact.length > 240 ? `${compact.slice(0, 239)}…` : compact;
		span.title = this.text;
		return span;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

class SummaryWidget extends WidgetType {
	constructor(readonly render: ReviewRender) {
		super();
	}

	eq(other: SummaryWidget): boolean {
		return (
			other.render.file === this.render.file &&
			other.render.groups.length === this.render.groups.length &&
			other.render.lines.length === this.render.lines.length
		);
	}

	toDOM(): HTMLElement {
		const bar = document.createElement("div");
		bar.className = "ocs-review-bar";
		bar.setAttribute("contenteditable", "false");

		const title = document.createElement("span");
		title.className = "ocs-review-bar-title";
		const count = this.render.groups.length;
		title.textContent = `👁 ${count} pending change${count === 1 ? "" : "s"}`;
		bar.appendChild(title);

		const actions = document.createElement("span");
		actions.className = "ocs-review-bar-actions";
		actions.appendChild(
			button("Keep all", "Accept every pending change in this note", "ocs-review-accept", () =>
				this.render.onAcceptAll(),
			),
		);
		actions.appendChild(
			button("Revert all", "Restore the note to its pre-agent state", "ocs-review-revert", () =>
				this.render.onRevertAll(),
			),
		);
		bar.appendChild(actions);
		return bar;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

class GroupActionsWidget extends WidgetType {
	constructor(
		readonly render: ReviewRender,
		readonly group: ReviewRenderGroup,
	) {
		super();
	}

	eq(other: GroupActionsWidget): boolean {
		return (
			other.render.file === this.render.file &&
			other.group.id === this.group.id &&
			other.group.line === this.group.line
		);
	}

	toDOM(): HTMLElement {
		const wrap = document.createElement("span");
		wrap.className = "ocs-review-actions ocs-review-group-actions";
		const accept = button("✓", "Keep this change", "ocs-review-accept", () =>
			this.render.onAcceptGroup(this.group.id),
		);
		const revert = button("↩", "Revert this change", "ocs-review-revert", () =>
			this.render.onRevertGroup(this.group.id),
		);
		wrap.appendChild(accept);
		wrap.appendChild(revert);
		return wrap;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

class LineActionsWidget extends WidgetType {
	constructor(
		readonly render: ReviewRender,
		readonly info: ReviewRenderLine,
	) {
		super();
	}

	eq(other: LineActionsWidget): boolean {
		return (
			other.render.file === this.render.file &&
			other.info.line === this.info.line &&
			other.info.count === this.info.count &&
			other.info.kind === this.info.kind
		);
	}

	toDOM(): HTMLElement {
		const wrap = document.createElement("span");
		wrap.className = "ocs-review-actions ocs-review-line-actions";
		const label = document.createElement("span");
		label.className = "ocs-review-line-label";
		label.textContent = `line ${this.info.line + 1}`;
		wrap.appendChild(label);
		wrap.appendChild(
			button("✓", "Keep all changes on this line", "ocs-review-accept", () =>
				this.render.onAcceptLine(this.info.line),
			),
		);
		wrap.appendChild(
			button("↩", "Revert all changes on this line", "ocs-review-revert", () =>
				this.render.onRevertLine(this.info.line),
			),
		);
		return wrap;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

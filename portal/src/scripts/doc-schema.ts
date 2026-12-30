import { Extension, InputRule } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import Heading from '@tiptap/extension-heading';
import Bold from '@tiptap/extension-bold';
import Italic from '@tiptap/extension-italic';
import Link from '@tiptap/extension-link';
import Blockquote from '@tiptap/extension-blockquote';
import HorizontalRule from '@tiptap/extension-horizontal-rule';
import HardBreak from '@tiptap/extension-hard-break';
import { BulletList, OrderedList, ListItem, ListKeymap } from '@tiptap/extension-list';
import { Plugin, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import type { Node as PmNode } from '@tiptap/pm/model';

/**
 * What a school document holds, as a Tiptap (ProseMirror) schema: paragraphs, headings (levels 1–3,
 * drawn as h2–h4 because the page title is the h1; `numbered` per heading), bold, italic, safe links,
 * bulleted and numbered lists (nested), quotes, dividers and line breaks. Nothing else: no underline,
 * code, images or tables, so pasted content is cut down to this. It's the same set the Markdown holds
 * (packages/school/src/doc-text.ts renderMarkdown / docJsonToMarkdown). The Markdown habits and
 * document-specific keys (dividers, heading numbers) live here too, so the tests load the same schema.
 * No DOM at import time: tests use it in node.
 */

const SAFE_HREF = /^(https?:\/\/|mailto:|tel:|#)/i;

/** The text style Heading `level` for the selection: lines in a list come out of it (listLinesToHeadings). */
export function setHeadingStyle(editor: import('@tiptap/core').Editor, level: 1 | 2 | 3): boolean {
	const lifted = listLinesToHeadings(editor.state.tr, level);
	if (lifted) editor.view.dispatch(lifted.scrollIntoView());
	return editor.chain().focus().clearNodes().setHeading({ level }).run() || Boolean(lifted);
}

/** h1/h2 → Heading 1, h3 → Heading 2, h4–h6 → Heading 3; drawn one tag down (Heading 1 is an h2). */
const DocHeading = Heading.extend({
	addOptions() { return { ...this.parent!(), levels: [1, 2, 3] }; },
	addAttributes() {
		return {
			...this.parent?.(),
			// Numbered or not (null: just made, numbered like its neighbors; see doc-editor). The number is
			// computed and drawn by a decoration (data-n="1.1"), never stored.
			numbered: { default: null, keepOnSplit: true, parseHTML: (element: HTMLElement) => element.hasAttribute('data-n'), renderHTML: (attrs: { numbered?: boolean | null }) => attrs.numbered ? { 'data-n': '' } : {} },
		};
	},
	parseHTML() {
		return (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const).map((tag) => ({ tag, attrs: { level: ({ h1: 1, h2: 1, h3: 2 } as Record<string, number>)[tag] ?? 3 } }));
	},
	renderHTML({ node, HTMLAttributes }) {
		return [`h${Math.max(1, Math.min(3, node.attrs.level)) + 1}`, HTMLAttributes, 0];
	},
	addKeyboardShortcuts() {
		// ⌘⌥1/2/3 set the style (as Google Docs does), rather than toggling it.
		return Object.fromEntries([1, 2, 3].map((level) => [`Mod-Alt-${level}`, () => setHeadingStyle(this.editor, level as 1 | 2 | 3)]));
	},
});

const LIST_TYPES = ['bulletList', 'orderedList'];
type ListLine = { depth: number; list: PmNode; head: boolean; node: PmNode; pos: number; out: boolean };

/**
 * The selected lines of a list become headings (Heading `level`). A heading can't sit inside a list item
 * (the Markdown can't hold one), so they come out of the list, which stays a list around them: the lines
 * before keep their nesting, the lines after it start at the left (a nested line needs the item it hangs
 * from) and a numbered list counts on (1, 2, heading, 3). Every line keeps its text and formatting.
 * Lines outside lists are left for setHeading. Null when the selection touches no list.
 */
export function listLinesToHeadings(tr: Transaction, level: number): Transaction | null {
	const { schema } = tr.doc.type;
	const { from, to } = tr.selection;
	const tops: { pos: number; node: PmNode }[] = [];
	tr.doc.forEach((node, offset) => { if (LIST_TYPES.includes(node.type.name) && offset < to && offset + node.nodeSize > from) tops.push({ pos: offset, node }); });
	if (!tops.length) return null;
	let newFrom: number | null = null, newTo: number | null = null, toStep = 0;
	for (const top of tops.reverse()) {
		const lines: ListLine[] = [];
		const walk = (list: PmNode, listPos: number, depth: number) => list.forEach((item, itemOffset) => {
			let head = true;
			item.forEach((child, childOffset) => {
				const pos = listPos + 1 + itemOffset + 1 + childOffset;
				if (child.isTextblock) { lines.push({ depth, list, head, node: child, pos, out: pos < to && pos + child.nodeSize > from }); head = false; }
				else if (LIST_TYPES.includes(child.type.name)) walk(child, pos, depth + 1);
			});
		});
		walk(top.node, top.pos, 0);
		const blocks: PmNode[] = [];
		let size = 0, counted = 0;
		const outs: { line: ListLine; at: number }[] = [];
		let run: ListLine[] = [];
		const flush = () => {
			if (!run.length) return;
			// Depths settle: the run shifts left until its shallowest line so far is at the left, and no line
			// is more than one deeper than the line before (siblings stay siblings).
			let shift = run[0].depth, depth = -1;
			const settled = run.map((line, index) => {
				shift = Math.min(shift, line.depth);
				depth = Math.min(line.depth - shift, depth + 1);
				return { ...line, depth, head: line.head || index === 0 };
			});
			for (const list of buildLists(settled, 0, top.node, counted)) { blocks.push(list.node); size += list.node.nodeSize; counted += list.items; }
			run = [];
		};
		for (const line of lines) {
			if (!line.out) { run.push(line); continue; }
			flush();
			const heading = schema.nodes.heading.create({ level, numbered: null }, line.node.content);
			outs.push({ line, at: top.pos + size });
			blocks.push(heading);
			size += heading.nodeSize;
		}
		flush();
		const caret = (pos: number) => {
			const hit = outs.find(({ line }) => pos >= line.pos && pos <= line.pos + line.node.nodeSize) ?? null;
			return hit ? hit.at + 1 + Math.max(0, Math.min(hit.line.node.content.size, pos - hit.line.pos - 1)) : null;
		};
		if (newTo === null) { newTo = caret(to); toStep = tr.steps.length + 1; }
		newFrom = caret(from) ?? newFrom;
		tr.replaceWith(top.pos, top.pos + top.node.nodeSize, blocks);
	}
	const mappedTo = newTo === null ? tr.mapping.map(to) : tr.mapping.slice(toStep).map(newTo);
	tr.setSelection(TextSelection.create(tr.doc, newFrom ?? tr.mapping.map(from), mappedTo));
	return tr;
}

/** Lines (depth from `depth` down) as lists: one list per run of the same kind at `depth`. */
function buildLists(lines: ListLine[], depth: number, top: PmNode, counted: number): { node: PmNode; items: number }[] {
	const { schema } = top.type;
	const out: { node: PmNode; items: number }[] = [];
	let i = 0;
	while (i < lines.length) {
		const kind = lines[i].list.type;
		const items: PmNode[] = [];
		while (i < lines.length && (lines[i].list.type === kind || !lines[i].head)) {
			const content: PmNode[] = [schema.nodes.paragraph.create(null, lines[i].node.content)];
			i += 1;
			while (i < lines.length && (lines[i].depth > depth || !lines[i].head)) {
				if (lines[i].depth === depth) { content.push(schema.nodes.paragraph.create(null, lines[i].node.content)); i += 1; continue; }
				let j = i;
				while (j < lines.length && lines[j].depth > depth) j += 1;
				content.push(...buildLists(lines.slice(i, j), depth + 1, top, 0).map((list) => list.node));
				i = j;
			}
			items.push(schema.nodes.listItem.create(null, content));
		}
		const ordered = kind.name === 'orderedList';
		const start = ordered && depth === 0 && top.type === kind ? Number(top.attrs.start ?? 1) + counted : 1;
		out.push({ node: kind.create(ordered ? { ...lines[i - 1]?.list.attrs, start } : null, items), items: items.length });
		counted += items.length;
	}
	return out;
}

/** A divider: "---" (or *** / ___) alone on a line, then space or Enter. */
const DIVIDER_TYPED = /^(?:-{3,}|\*{3,}|_{3,})$/;
const DocDivider = HorizontalRule.extend({
	addInputRules() {
		return [new InputRule({
			find: /^(?:-{3,}|\*{3,}|_{3,})\s$/,
			handler: ({ state, range }) => {
				const $from = state.doc.resolve(range.from);
				if ($from.depth !== 1 || $from.parent.type.name !== 'paragraph' || $from.parent.textContent.length !== range.to - range.from) return null;
				replaceWithDivider(state.tr, $from.before());
			},
		})];
	},
});

/** The paragraph at `start` becomes a divider and an empty line after it, the caret in that line. */
function replaceWithDivider(tr: import('@tiptap/pm/state').Transaction, start: number) {
	const { schema } = tr.doc.type;
	const block = tr.doc.nodeAt(start)!;
	tr.replaceWith(start, start + block.nodeSize, [schema.nodes.horizontalRule.create(), schema.nodes.paragraph.create()]);
	tr.setSelection(TextSelection.create(tr.doc, start + 2));
	return tr;
}

/** "1. " or "2.1 " typed at the start of a heading numbers it (the written number itself is never kept). */
const HEADING_NUMBER_TYPED = /^(?:\d+(?:\.\d+)*\.|\d+(?:\.\d+)+)\s$/;

/** Document keys: dividers by Enter, Backspace/Delete next to a divider, heading numbers, no underline. */
const DocKeys = Extension.create({
	name: 'docKeys',
	priority: 1000,
	addInputRules() {
		return [new InputRule({
			find: HEADING_NUMBER_TYPED,
			handler: ({ state, range }) => {
				const $from = state.doc.resolve(range.from);
				if ($from.parent.type.name !== 'heading') return null;
				state.tr.delete(range.from, range.to).setNodeAttribute($from.before(), 'numbered', true);
			},
		})];
	},
	addKeyboardShortcuts() {
		const nextToDivider = (back: boolean) => () => {
			const { state, view } = this.editor;
			const { selection } = state;
			if (!selection.empty || selection.$from.depth !== 1 || !selection.$from.parent.isTextblock) return false;
			const $at = selection.$from;
			if (back ? $at.parentOffset !== 0 : $at.parentOffset !== $at.parent.content.size) return false;
			const index = $at.index(0);
			const sibling = state.doc.maybeChild(back ? index - 1 : index + 1);
			if (sibling?.type.name !== 'horizontalRule') return false;
			const at = back ? $at.before() - sibling.nodeSize : $at.after();
			view.dispatch(state.tr.delete(at, at + sibling.nodeSize).scrollIntoView());
			return true;
		};
		// ↑/↓ from a line next to a divider goes to the line past it, as in Google Docs (ProseMirror would
		// select the divider, and the next key typed would replace it). A divider at an end gets a line.
		const overDivider = (down: boolean) => () => {
			const { state, view } = this.editor;
			const { selection, doc } = state;
			if (!selection.empty || !(selection instanceof TextSelection)) return false;
			const $head = selection.$head;
			// Cheap checks first: the browser moves the caret itself unless a divider is next.
			if (doc.maybeChild($head.index(0) + (down ? 1 : -1))?.type.name !== 'horizontalRule') return false;
			// On the paragraph's last (↓) or first (↑) line? (Measured here: view.endOfTextblock can leave ProseMirror
			// blind to the browser's own caret move when the answer is no.)
			const line = view.coordsAtPos($head.pos), block = (view.nodeDOM($head.before()) as HTMLElement | null)?.getBoundingClientRect();
			const height = Math.max(8, line.bottom - line.top);
			if (block && (down ? block.bottom - line.bottom : line.top - block.top) > height * 0.8) return false;
			// Only from the first (↑) or last (↓) line of the top-level block.
			let edge = -1;
			doc.nodesBetween($head.before(1), $head.after(1), (node, pos) => {
				if (node.isTextblock) { if (down || edge < 0) edge = pos; return false; }
				return true;
			});
			if (edge !== $head.before()) return false;
			let index = $head.index(0) + (down ? 1 : -1), skipped = 0;
			while (doc.maybeChild(index)?.type.name === 'horizontalRule') { index += down ? 1 : -1; skipped += 1; }
			if (!skipped) return false;
			let pos = 0;
			for (let i = 0; i < Math.max(0, index); i += 1) pos += doc.child(i).nodeSize;
			const tr = state.tr;
			const target = doc.maybeChild(index);
			if (!target) {
				tr.insert(pos, state.schema.nodes.paragraph.create());
				tr.setSelection(TextSelection.create(tr.doc, pos + 1));
			} else {
				// Keep the caret's column where the line allows it.
				const caret = view.coordsAtPos($head.pos);
				const box = (view.nodeDOM(pos) as HTMLElement | null)?.getBoundingClientRect();
				const hit = box && view.posAtCoords({ left: caret.left, top: down ? box.top + 4 : box.bottom - 4 });
				const $hit = hit && hit.pos >= pos && hit.pos <= pos + target.nodeSize ? doc.resolve(hit.pos) : null;
				tr.setSelection($hit?.parent.isTextblock ? TextSelection.create(doc, $hit.pos) : Selection.near(doc.resolve(down ? pos : pos + target.nodeSize), down ? 1 : -1));
			}
			view.dispatch(tr.scrollIntoView());
			return true;
		};
		// Delete at the end of a list's last item pulls the next line's text up into it (rather than making it an item).
		const joinAfterList = () => {
			const { state, view } = this.editor;
			const { selection, doc } = state;
			const $at = selection.$from;
			if (!selection.empty || $at.depth < 3 || !$at.parent.isTextblock || $at.parentOffset !== $at.parent.content.size) return false;
			if (!['bulletList', 'orderedList'].includes($at.node(1).type.name)) return false;
			let last = -1;
			doc.nodesBetween($at.before(1), $at.after(1), (node, pos) => { if (node.isTextblock) { last = pos; return false; } return true; });
			if (last !== $at.before()) return false;
			const next = doc.maybeChild($at.index(0) + 1);
			if (!next?.isTextblock) return false;
			view.dispatch(state.tr.delete($at.pos, $at.after(1) + 1).scrollIntoView());
			return true;
		};
		// Backspace at the start of a line just after a list joins it to the list's last item (as in Google Docs).
		const joinIntoList = () => {
			const { state, view } = this.editor;
			const { selection, doc } = state;
			const $at = selection.$from;
			if (!selection.empty || $at.depth !== 1 || !$at.parent.isTextblock || $at.parentOffset !== 0) return false;
			const before = doc.maybeChild($at.index(0) - 1);
			if (!before || !['bulletList', 'orderedList'].includes(before.type.name)) return false;
			const listStart = $at.before() - before.nodeSize;
			let end = -1;
			before.descendants((node, pos) => { if (node.isTextblock) { end = listStart + 1 + pos + node.nodeSize - 1; return false; } return true; });
			if (end < 0) return false;
			view.dispatch(state.tr.delete(end, $at.pos).scrollIntoView());
			return true;
		};
		return {
			ArrowDown: overDivider(true),
			ArrowUp: overDivider(false),
			Enter: () => {
				const { state, view } = this.editor;
				const { $from, empty } = state.selection;
				if (!empty || $from.depth !== 1 || $from.parent.type.name !== 'paragraph' || !DIVIDER_TYPED.test($from.parent.textContent)) return false;
				view.dispatch(replaceWithDivider(state.tr, $from.before()).scrollIntoView());
				return true;
			},
			Backspace: () => nextToDivider(true)() || joinIntoList(),
			Delete: () => nextToDivider(false)() || joinAfterList(),
			'Mod-u': () => true,
			'Mod-\\': () => this.editor.chain().focus().unsetAllMarks().run(),
		};
	},
});

/**
 * Smart punctuation as it's typed, as Google Docs does: "quotes" curl, ' is an apostrophe, word--word is an
 * em dash and a spaced -- an en dash. Never in a link or a web/mail address being typed, and never at a line's
 * start (so ---, "- " and the other Markdown habits are untouched). ⌘Z right after one puts the typed
 * characters back; a second ⌘Z removes them.
 */
const SMART = 'smartPunctuation';
const OPENS = /[\s([{\u2014\u2013\u201c\u2018-]/;
/** `replace` names what in the match changes: [start, end, new text] (so the letters around keep their marks). */
function smartRule(find: RegExp, replace: (before: string) => [number, number, string]) {
	return new InputRule({
		find,
		handler: ({ state, range }) => {
			const $from = state.doc.resolve(range.from);
			if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null;
			const linked = (marks: readonly { type: { name: string } }[]) => marks.some((mark) => mark.type.name === 'link');
			if (linked($from.marks()) || linked(state.storedMarks ?? [])) return null;
			const line = (end: number) => $from.parent.textBetween(0, Math.min(end, $from.parent.content.size), undefined, '\ufffc');
			const before = line($from.parentOffset);
			// The word being typed: an address (https://…, www.…, name@…, a path) keeps its characters.
			if (/(?:[a-z][\w+.-]*:\/\/|www\.|@|\/)\S*$/i.test(line($from.parentOffset + range.to - range.from))) return null;
			const [start, end, text] = replace(before);
			state.tr.insertText(text, range.from + start, range.from + end).setMeta(SMART, true);
		},
	});
}
const SmartPunctuation = Extension.create({
	name: SMART,
	priority: 1100,
	addInputRules() {
		return [
			smartRule(/"$/, (before) => [0, 1, !before || OPENS.test(before.at(-1)!) ? '\u201c' : '\u201d']),
			smartRule(/'$/, (before) => [0, 1, !before || OPENS.test(before.at(-1)!) ? '\u2018' : '\u2019']),
			smartRule(/[^\s-]--[^\s-]$/, () => [1, 3, '\u2014']),
			smartRule(/\S\s--\s$/, () => [2, 4, '\u2013']),
		];
	},
	addKeyboardShortcuts() {
		// The typed characters are their own undo step, before the conversion: ⌘Z right after one puts them
		// back, a second ⌘Z removes them. Backspace right after one deletes (Tiptap's would un-convert).
		const lastSmart = () => this.editor.state.plugins.some((plugin) => (plugin.spec as { isInputRules?: boolean }).isInputRules
			&& (plugin.getState(this.editor.state) as { transform?: { getMeta?: (key: string) => unknown } } | null)?.transform?.getMeta?.(SMART));
		return {
			Backspace: () => {
				if (!lastSmart()) return false;
				const { selection, tr } = this.editor.state;
				if (!selection.empty || selection.$from.parentOffset === 0) return false;
				this.editor.view.dispatch(tr.delete(selection.from - 1, selection.from).scrollIntoView());
				return true;
			},
		};
	},
});

/**
 * What deleting whole lines leaves behind:
 * - Cutting whole lines (a triple click, or from a line's start to a line's end) takes the lines away, as
 *   Google Docs does, rather than leaving an empty line where they were (they're being moved).
 * - Deleting from a heading's start into the text after it (a section) leaves an empty line of text, not
 *   an empty heading holding the next number.
 */
const WholeLines = Extension.create({
	name: 'wholeLines',
	addProseMirrorPlugins() {
		return [new Plugin({
			appendTransaction(trs, before, state) {
				const tr = trs.find((each) => each.docChanged);
				const old = before.selection;
				if (!tr || old.empty || !(old instanceof TextSelection) || old.$from.parentOffset !== 0 || old.$from.depth !== 1) return null;
				const { $from } = state.selection;
				if (!state.selection.empty || $from.depth !== 1 || $from.parent.content.size !== 0 || $from.before() !== old.$from.before()) return null;
				const cut = trs.some((each) => each.getMeta('uiEvent') === 'cut');
				if (cut && old.$to.depth === 1 && old.$to.parentOffset === old.$to.parent.content.size && state.doc.childCount > 1) {
					const at = $from.before();
					const next = state.tr.delete(at, at + $from.parent.nodeSize);
					return next.setSelection(Selection.near(next.doc.resolve(Math.min(at, next.doc.content.size)), 1));
				}
				if ($from.parent.type.name === 'heading' && old.$to.pos > old.$from.end()) return state.tr.setNodeMarkup($from.before(), state.schema.nodes.paragraph);
				return null;
			},
		})];
	},
});

/** Tab outside a list does nothing (rather than leaving the page for the next button), as a document's Tab would. */
const KeepTab = Extension.create({
	name: 'keepTab',
	priority: 1,
	addKeyboardShortcuts() {
		return { Tab: () => this.editor.isEditable, 'Shift-Tab': () => this.editor.isEditable };
	},
});

/** The document's schema and editing rules (doc-editor adds the page's own behavior). */
export function docExtensions() {
	return [
		Document, Text, Paragraph, DocHeading, Bold, Italic, HardBreak, DocDivider, DocKeys, KeepTab, SmartPunctuation, WholeLines,
		Blockquote.extend({ content: 'paragraph+' }),
		BulletList, OrderedList, ListKeymap,
		// An item may hold more than one paragraph (written as lines of one item): a list made over several paragraphs needs it.
		ListItem.extend({ content: 'paragraph (paragraph | bulletList | orderedList)*' }),
		// Typing right after a link doesn't extend it (as in Google Docs).
		Link.extend({ inclusive: () => false }).configure({
			openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: 'https', protocols: ['mailto', 'tel'],
			isAllowedUri: (url) => SAFE_HREF.test(url.trim()),
			HTMLAttributes: { target: '_blank', rel: 'noopener', class: null },
		}),
	];
}

/**
 * The document's text as comments see it: the server's docPlainText rule (every textblock and line break
 * is a space, whitespace collapsed), with the document position of each character, so a quote can be
 * found in the editor and a selection turned into a quote.
 */
export function docText(doc: PmNode): { text: string; at: number[] } {
	let text = '';
	const at: number[] = [];
	const push = (char: string, pos: number) => {
		if (/\s/.test(char)) {
			if (!text || text.endsWith(' ')) return;
			text += ' ';
		} else text += char;
		at.push(pos);
	};
	doc.descendants((node, pos) => {
		if (node.isTextblock) push(' ', pos);
		else if (node.isText) for (let i = 0; i < node.text!.length; i += 1) push(node.text![i], pos + i);
		else if (node.type.name === 'hardBreak') push(' ', pos);
		return true;
	});
	return { text, at };
}

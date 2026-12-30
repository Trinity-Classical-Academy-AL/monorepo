import { Editor, Extension, getMarkRange } from '@tiptap/core';
import { Plugin, PluginKey, Selection, TextSelection, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { DOMParser as SchemaParser, Fragment, Slice, type Node as PmNode, type ParseOptions } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import { UndoRedo, Gapcursor } from '@tiptap/extensions';
import { docJsonToMarkdown, docRevision, findQuote, headingNumberer, normalizeSpace, quoteIndexes, renderMarkdown, slugify, splitHeadingNumber } from '@tca/school/doc-text';
import { docExtensions, docText, setHeadingStyle } from './doc-schema';

/**
 * A draft as a document (components/pages/docs/DocPage.astro), on Tiptap (ProseMirror): the paper's
 * page is the editor, editable for admins and read-only for staff (who comment). Loaded by doc-review.ts.
 * - Saves itself ~0.8s after typing stops: the document as one Markdown body (docJsonToMarkdown),
 *   posted as `save-doc`. One save at a time; a failed one retries. Saving never touches the page,
 *   the caret or the undo history.
 * - Leaving the page (a link, a form, closing the tab) waits for a pending save first.
 * - The toolbar (text style, bold, italic, link, lists, divider, number this heading) reflects the
 *   selection; the bar over a selection runs the same commands (`data-de-cmd`). Shortcuts and Markdown
 *   habits: doc-schema.ts and Tiptap's (⌘B ⌘I ⌘K, ⌘⌥0–3, ⌘⇧7/8, Tab/⇧Tab in lists, "# ", "- ", "1. ",
 *   "> ", "---").
 * - Numbered headings: a heading's `numbered` flag; the numbers (headingNumberer, the rule the reader
 *   and the Markdown use) are decorations (data-n, drawn by CSS), as are Heading 1s' anchors (id).
 *   A new heading is numbered like the nearest heading at its level.
 * - Comments' passages are decorations too, mapped through every edit (doc-review.ts drives them).
 * - Pastes come in clean (the schema keeps only what a document holds); plain text reads as Markdown.
 * The layout renders the page twice (desktop and phone shells); each copy is its own editor, and only
 * the one being typed in saves.
 */

const SAVE_AFTER = 800;
const RETRY_AFTER = 5000;

/** `shown: false`: followed through edits (so its passage is saved) but not highlighted (a resolved thread the rail hides). */
export type Thread = { id: string; quote: string; occurrence: number | null; done: boolean; shown?: boolean };
export type DocView = {
	editor: Editor;
	editable: boolean;
	/** Find each thread's passage; returns the ids found. */
	setThreads: (threads: Thread[]) => Set<string>;
	paint: (active: string, hidden: boolean) => void;
	/** A thread passage's top, in viewport pixels (null when it's gone). */
	threadTop: (id: string) => number | null;
	scrollToThread: (id: string) => void;
	/** The selected passage (2+ characters) and which occurrence of it this is; `top` in viewport pixels. */
	passage: () => { quote: string; occurrence: number; top: number } | null;
	onThreadClick: (handler: (id: string) => void) => void;
	flush: () => Promise<void>;
	/** Every followed comment's passage as it is now (quote + occurrence), for the save. */
	anchors: () => { id: string; quote: string; occurrence: number }[];
};

type Saver = { root: HTMLElement; dirty: boolean; saving: Promise<void> | null; flush: () => Promise<void> };
const savers: Saver[] = [];
const editors: Editor[] = [];
/** Per draft: the revisions this page knows it at, and whether someone else's save stopped this page saving. */
const revisions = new Map<string, string[]>();
const conflicts = new Set<string>();

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** What's typed in the link box: a web, mail or phone link (example.org → https://example.org). */
const safeHref = (value: string) => {
	const href = value.trim();
	if (!href) return '';
	if (/^(https?:\/\/|mailto:|tel:|#)/i.test(href)) return href;
	if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(href)) return `mailto:${href}`;
	if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(href)) return `https://${href}`;
	return '';
};

/** Pasted HTML tidied before the schema reads it: Office/Docs leftovers out, a "2. Costs" heading numbered. */
function tidyPaste(html: string): string {
	const doc = new DOMParser().parseFromString(html, 'text/html');
	doc.querySelectorAll('style,meta,title,script,o\\:p').forEach((node) => node.remove());
	// Google Docs puts <br>s between paragraphs for blank lines; spacing is the document's own (so do empty paragraphs).
	doc.querySelectorAll('body > br, body > b > br, body > span > br').forEach((node) => node.remove());
	wordLists(doc);
	for (const p of doc.querySelectorAll('p')) if (!p.textContent?.trim() && !p.querySelector('img,br')) p.remove();
	// A table's rows become lines (a document has no tables).
	for (const table of doc.querySelectorAll('table')) {
		const rows = [...table.querySelectorAll('tr')].map((row) => {
			const line = doc.createElement('p');
			[...row.querySelectorAll('td,th')].forEach((cell, index) => { if (index) line.append(' · '); line.append(...cell.childNodes); });
			return line;
		});
		table.replaceWith(...rows);
	}
	for (const heading of doc.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
		const own = splitHeadingNumber(heading.textContent?.trimStart() ?? '');
		if (!own.numbered || heading.hasAttribute('data-n')) continue;
		// Take the written number off the first text in it.
		const walker = doc.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
		let left = (heading.textContent?.length ?? 0) - own.text.length;
		for (let node = walker.nextNode() as Text | null; node && left > 0; node = walker.nextNode() as Text | null) {
			const cut = Math.min(left, node.data.length);
			node.data = node.data.slice(cut);
			left -= cut;
		}
		heading.setAttribute('data-n', '');
	}
	return doc.body.innerHTML;
}

/**
 * Word writes list items as paragraphs (`style="mso-list:l0 level2 lfo1"`, the bullet or number as text in an
 * `mso-list:Ignore` span): back into real lists, nested by level, numbered when the marker is a number or letter.
 */
function wordLists(doc: Document) {
	const level = (node: Element | null) => /mso-list:\s*l\d+\s+level(\d+)/i.exec(node?.getAttribute('style') ?? '')?.[1];
	for (const first of doc.querySelectorAll('p')) {
		if (!first.isConnected || !level(first) || level(first.previousElementSibling)) continue;
		const stack: { level: number; list: HTMLElement }[] = [];
		const anchor = doc.createElement('div');
		first.before(anchor);
		for (let item: Element | null = first; item && level(item);) {
			const next: Element | null = item.nextElementSibling;
			const depth = Number(level(item));
			const ignore = item.querySelector('[style*="mso-list:Ignore" i]');
			const marker = (ignore?.textContent ?? '').replace(/\s+/g, '');
			ignore?.remove();
			while (stack.length && stack.at(-1)!.level > depth) stack.pop();
			if (!stack.length || stack.at(-1)!.level < depth) {
				const list = doc.createElement(/^(\d+|[a-z]{1,4})[.)]$/i.test(marker) ? 'ol' : 'ul');
				const parent = stack.at(-1)?.list.lastElementChild;
				if (parent) parent.append(list); else anchor.append(list);
				stack.push({ level: depth, list });
			}
			const li = doc.createElement('li');
			const p = doc.createElement('p');
			p.append(...item.childNodes);
			li.append(p);
			stack.at(-1)!.list.append(li);
			item.remove();
			item = next;
		}
		anchor.replaceWith(...anchor.childNodes);
	}
}

/**
 * Plain text as Markdown, with every line its own paragraph (as Google Docs pastes it); list and quote lines
 * stay together, and •-style bullets are list items.
 */
function plainToMarkdown(text: string): string {
	const lines = text.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/^(\s*)[•◦▪▫‣⁃●○■□–]\s+/, '$1- '));
	const listy = (line: string) => /^\s*([-*+]|\d+[.)])\s/.test(line);
	return lines.map((line, index) => {
		const next = lines[index + 1];
		if (next === undefined) return line;
		const together = (listy(line) || /^\s/.test(line)) && (listy(next) || /^\s+\S/.test(next)) || /^>/.test(line) && /^>/.test(next);
		return line + (together || !line.trim() ? '\n' : '\n\n');
	}).join('');
}

/** The document (or part of it) as plain text for the clipboard: a line per paragraph, lists marked and indented. */
function plainText(fragment: Fragment, depth = 0, out: string[] = []): string[] {
	fragment.forEach((node) => {
		if (node.isTextblock) out.push(node.textBetween(0, node.content.size, '', '\n'));
		else if (node.type.name === 'bulletList' || node.type.name === 'orderedList') {
			let n = Number(node.attrs.start ?? 1) - 1;
			node.forEach((item) => {
				n += 1;
				const marker = node.type.name === 'orderedList' ? `${n}. ` : '- ';
				item.forEach((child, _offset, index) => {
					if (child.isTextblock) out.push(`${'  '.repeat(depth)}${index === 0 ? marker : ' '.repeat(marker.length)}${child.textContent}`);
					else plainText(Fragment.from(child), depth + 1, out);
				});
			});
		} else if (node.type.name === 'blockquote') plainText(node.content, depth, out);
	});
	return out;
}

/** Pasted HTML with no blocks in it (a phrase copied from a page) keeps its spaces: "BIG " stays "BIG ", not "BIG". */
class PasteParser extends SchemaParser {
	parseSlice(dom: Node, options: ParseOptions = {}) {
		const inline = dom instanceof Element && !dom.querySelector('p,div,h1,h2,h3,h4,h5,h6,li,ul,ol,blockquote,hr,table,pre,br');
		return super.parseSlice(dom, inline ? { ...options, preserveWhitespace: true } : options);
	}
}

// ---- Decorations ----

/** Heading numbers (data-n) and Heading 1 anchors (id="s-<slug>"), from where each heading sits. */
function headingDecorations(doc: PmNode, suffix: string): DecorationSet {
	const number = headingNumberer();
	const taken = new Map<string, number>();
	const decorations: Decoration[] = [];
	doc.forEach((node, offset) => {
		if (node.type.name !== 'heading') return;
		const attrs: Record<string, string> = {};
		const n = number(node.attrs.level, Boolean(node.attrs.numbered));
		if (n) attrs['data-n'] = n;
		const title = node.textContent.trim();
		if (node.attrs.level === 1 && title) {
			const base = slugify(title);
			const count = (taken.get(base) ?? 0) + 1;
			taken.set(base, count);
			attrs.id = `s-${count > 1 ? `${base}-${count}` : base}${suffix}`;
		}
		if (Object.keys(attrs).length) decorations.push(Decoration.node(offset, offset + node.nodeSize, attrs));
	});
	return DecorationSet.create(doc, decorations);
}

/** A new heading (numbered: null) is numbered like the nearest heading at its level before it (else after it). */
function settleNumbering(state: EditorState) {
	const headings: { pos: number; level: number; numbered: boolean | null }[] = [];
	state.doc.forEach((node, offset) => { if (node.type.name === 'heading') headings.push({ pos: offset, level: node.attrs.level, numbered: node.attrs.numbered }); });
	if (!headings.some((heading) => heading.numbered === null)) return null;
	const tr = state.tr;
	headings.forEach((heading, index) => {
		if (heading.numbered !== null) return;
		const like = (list: typeof headings) => list.find((other) => other.level === heading.level && other.numbered !== null)?.numbered;
		const numbered = like(headings.slice(0, index).reverse()) ?? like(headings.slice(index + 1)) ?? false;
		tr.setNodeAttribute(heading.pos, 'numbered', numbered);
	});
	return tr;
}

type Range = { id: string; from: number; to: number; done: boolean; shown: boolean };
type Comments = { ranges: Range[]; active: string; hidden: boolean; decorations: DecorationSet };
const commentsKey = new PluginKey<Comments>('docComments');
const paintComments = (doc: PmNode, value: Omit<Comments, 'decorations'>): Comments => ({
	...value,
	decorations: value.hidden ? DecorationSet.empty : DecorationSet.create(doc, value.ranges.filter((range) => range.to > range.from && range.shown).map((range) =>
		Decoration.inline(range.from, range.to, { class: `sd-hl${range.done ? ' sd-hl-done' : ''}${range.id === value.active ? ' sd-hl-on' : ''}` }))),
});

// ---- One page ----

export function mountDoc(root: HTMLElement): DocView {
	const page = root.querySelector<HTMLElement>('[data-sd-page]')!;
	const editable = root.hasAttribute('data-de-root');
	const suffix = root.closest('.shell-m') ? '-m' : '';
	let threadClick: (id: string) => void = () => {};
	let openLink = () => {};

	const pageBehavior = Extension.create({
		name: 'docPage',
		addKeyboardShortcuts: () => ({ 'Mod-k': () => { openLink(); return true; } }),
		addProseMirrorPlugins() {
			return [
				new Plugin({
					key: new PluginKey('docHeadings'),
					state: {
						init: (_, state) => headingDecorations(state.doc, suffix),
						apply: (tr, value) => tr.docChanged ? headingDecorations(tr.doc, suffix) : value,
					},
					props: { decorations(state) { return this.getState(state); } },
					appendTransaction: (transactions, _, state) => transactions.some((tr) => tr.docChanged) ? settleNumbering(state) : null,
				}),
				// Undo goes back a word at a time (and Enter, and a paste, on their own), not a whole burst of typing.
				new Plugin({
					key: new PluginKey('docUndoSteps'),
					props: {
						handleTextInput: (view, from, _to, text) => {
							const $from = view.state.doc.resolve(from);
							const wordEnds = /^\s/.test(text) && $from.parentOffset > 0 && !/\s/.test(view.state.doc.textBetween(from - 1, from, ' ', ' '));
							// A new step at each space after a word, and at the first letter on a line (so Enter is a step of its own).
							if (wordEnds || $from.parentOffset === 0) view.dispatch(closeHistory(view.state.tr));
							return false;
						},
						handleKeyDown: (view, event) => {
							if (event.key === 'Enter') view.dispatch(closeHistory(view.state.tr));
							return false;
						},
						handlePaste: (view) => { view.dispatch(closeHistory(view.state.tr)); return false; },
						handleDOMEvents: {
							// A triple click (or more) selects the paragraph's text, not into the next one (typing then
							// replaces just it). Counted by the browser's click count, so a fourth quick click doesn't fall
							// back to the browser's own selection.
							mousedown: (view, event) => {
								if (event.detail < 3 || event.button !== 0 || event.shiftKey) return false;
								const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
								const $pos = hit ? view.state.doc.resolve(hit.pos) : null;
								if (!$pos?.parent.isTextblock) return false;
								event.preventDefault();
								view.focus();
								view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, $pos.start(), $pos.end())));
								return true;
							},
						},
					},
				}),
				new Plugin<Comments>({
					key: commentsKey,
					state: {
						init: () => ({ ranges: [], active: '', hidden: false, decorations: DecorationSet.empty }),
						apply: (tr, value) => {
							const meta = tr.getMeta(commentsKey) as Partial<Comments> | undefined;
							if (!meta && !tr.docChanged) return value;
							const ranges = meta?.ranges ?? value.ranges.map((range) => ({ ...range, from: tr.mapping.map(range.from, 1), to: tr.mapping.map(range.to, -1) }));
							return paintComments(tr.doc, { ranges, active: meta?.active ?? value.active, hidden: meta?.hidden ?? value.hidden });
						},
					},
					props: {
						decorations(state) { return commentsKey.getState(state)?.decorations; },
						// A click (not a selection) on a commented passage opens its comment: the smallest one there.
						handleClick: (view, pos) => {
							const value = commentsKey.getState(view.state);
							if (!value || value.hidden) return false;
							const hit = value.ranges.filter((range) => range.from <= pos && pos <= range.to && range.to > range.from).sort((a, b) => (a.to - a.from) - (b.to - b.from))[0];
							if (hit) threadClick(hit.id);
							return false;
						},
					},
				}),
			];
		},
	});

	const content = page.querySelector('.de-nothing') ? '' : page.innerHTML;
	const editor = new Editor({
		element: { mount: page },
		content,
		editable,
		injectCSS: true,
		extensions: [...docExtensions(), UndoRedo, Gapcursor, pageBehavior],
		editorProps: {
			transformPastedHTML: tidyPaste,
			// Plain text reads as Markdown habits ("# " a heading, "- " a list); each line is a paragraph. Words
			// pasted into a line keep their spaces.
			clipboardTextParser: (text, $context, _plain, pmView): Slice => {
				const { schema } = pmView.state;
				if (!/\n/.test(text.trim()) && !/^\s*(#{1,4}\s|[-*+>]\s|\d+[.)]\s|[-*_]{3,}\s*$)/.test(text)) {
					const holder = document.createElement('div');
					holder.innerHTML = renderMarkdown(text.trim(), 2);
					const parsed = SchemaParser.fromSchema(schema).parseSlice(holder, { context: $context });
					const inline = parsed.content.firstChild?.isTextblock ? parsed.content.firstChild.content : Fragment.empty;
					const lead = /^\s+/.test(text) ? [schema.text(' ')] : [], trail = /\S\s+$/.test(text) ? [schema.text(' ')] : [];
					if (inline.size) return new Slice(Fragment.from(schema.nodes.paragraph.create(null, Fragment.from(lead).append(inline).append(Fragment.from(trail)))), 1, 1);
				}
				const holder = document.createElement('div');
				holder.innerHTML = renderMarkdown(plainToMarkdown(text), 2);
				return SchemaParser.fromSchema(schema).parseSlice(holder, { context: $context });
			},
			clipboardTextSerializer: (slice) => plainText(slice.content).join('\n'),
			// Scrolling to the caret leaves room for the sticky toolbar.
			scrollThreshold: { top: 72, bottom: 32, left: 0, right: 0 },
			scrollMargin: { top: 72, bottom: 32, left: 0, right: 0 },
		},
	});
	editors.push(editor);
	const view = editor.view;
	view.setProps({ clipboardParser: new PasteParser(view.state.schema, SchemaParser.fromSchema(view.state.schema).rules) });
	const setEmpty = () => page.classList.toggle('de-empty', editor.isEmpty);
	setEmpty();

	// ---- Comments' passages ----
	// The text between two document positions as a comment quote, and which occurrence of it it is.
	const quoteAt = ({ text, at }: { text: string; at: number[] }, from: number, to: number) => {
		let start = -1, end = -1;
		for (let i = 0; i < at.length; i += 1) if (at[i] >= from && at[i] < to) { if (start < 0) start = i; end = i + 1; }
		if (start < 0) return null;
		while (text[start] === ' ' && start < end) start += 1;
		while (text[end - 1] === ' ' && end > start) end -= 1;
		const quote = text.slice(start, end);
		if (quote.length < 2) return null;
		return { quote, occurrence: quoteIndexes(text, quote).filter((index) => index < start).length };
	};
	// Where every followed comment's passage is now, saved with the body (save-doc) so it's found after a reload.
	// A passage deleted outright is left out: its comment keeps its old quote ("Passage not found").
	const anchorsNow = () => {
		const ranges = commentsKey.getState(view.state)?.ranges ?? [];
		if (!ranges.length) return [];
		const text = docText(view.state.doc);
		return ranges.flatMap((range) => { const found = range.to > range.from ? quoteAt(text, range.from, range.to) : null; return found ? [{ id: range.id, ...found }] : []; });
	};
	const dispatchComments = (meta: Partial<Comments>) => view.dispatch(view.state.tr.setMeta(commentsKey, meta).setMeta('addToHistory', false));
	const api: DocView = {
		editor, editable,
		setThreads(threads) {
			const { text, at } = docText(view.state.doc);
			const ranges: Range[] = [];
			for (const thread of threads) {
				const quote = normalizeSpace(thread.quote).trim();
				const start = quote ? findQuote(text, quote, thread.occurrence) : -1;
				if (start < 0) continue;
				ranges.push({ id: thread.id, from: at[start], to: at[start + quote.length - 1] + 1, done: thread.done, shown: thread.shown !== false });
			}
			dispatchComments({ ranges });
			return new Set(ranges.filter((range) => range.shown).map((range) => range.id));
		},
		paint(active, hidden) { dispatchComments({ active, hidden }); },
		threadTop(id) {
			const range = commentsKey.getState(view.state)?.ranges.find((item) => item.id === id);
			return range && range.to > range.from ? view.coordsAtPos(range.from).top : null;
		},
		scrollToThread(id) {
			const range = commentsKey.getState(view.state)?.ranges.find((item) => item.id === id);
			if (!range || range.to <= range.from) return;
			const { node } = view.domAtPos(range.from);
			(node instanceof Element ? node : node.parentElement)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		},
		passage() {
			const { from, to, empty } = view.state.selection;
			if (empty) return null;
			const found = quoteAt(docText(view.state.doc), from, to);
			return found && { ...found, top: view.coordsAtPos(from).top };
		},
		onThreadClick(handler) { threadClick = handler; },
		anchors: anchorsNow,
		flush: async () => {},
	};

	// The outline (Heading 1s) follows the document; a read-only page keeps the server's.
	const outline = root.querySelector<HTMLOListElement>('[data-de-outline]');
	const outlineEmpty = root.querySelector<HTMLElement>('[data-de-outline-empty]');
	let outlineTimer = 0;
	function refreshOutline() {
		clearTimeout(outlineTimer);
		outlineTimer = window.setTimeout(() => {
			if (!outline || editor.isDestroyed) return;
			const items: HTMLLIElement[] = [];
			const number = headingNumberer();
			view.state.doc.forEach((node, offset) => {
				if (node.type.name !== 'heading') return;
				const n = number(node.attrs.level, Boolean(node.attrs.numbered));
				if (node.attrs.level !== 1 || !node.textContent.trim()) return;
				const item = document.createElement('li');
				const button = document.createElement('button');
				button.type = 'button';
				button.textContent = node.textContent.trim();
				if (n) button.dataset.n = n;
				button.addEventListener('click', () => {
					const at = view.state.doc.resolve(Math.min(offset + 1, view.state.doc.content.size));
					(view.nodeDOM(offset) as HTMLElement | null)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
					editor.chain().focus(undefined, { scrollIntoView: false }).setTextSelection(at.end()).run();
				});
				item.append(button);
				items.push(item);
			});
			outline.replaceChildren(...items);
			if (outlineEmpty) outlineEmpty.hidden = items.length > 0;
		}, 150);
	}

	editor.on('update', () => {
		setEmpty();
		if (editable) refreshOutline();
		root.dispatchEvent(new CustomEvent('de:change'));
	});
	if (editable) bindEditing(root, editor, api, (handler) => { openLink = handler; });
	return api;
}

// ---- Editing (admins, drafts) ----

function bindEditing(root: HTMLElement, editor: Editor, api: DocView, setOpenLink: (handler: () => void) => void) {
	const status = root.querySelector<HTMLElement>('[data-de-status]')!;
	const style = root.querySelector<HTMLSelectElement>('[data-de-style]')!;
	const linkBox = root.querySelector<HTMLElement>('[data-de-link]')!;
	const linkUrl = root.querySelector<HTMLInputElement>('[data-de-link-url]')!;
	const view = editor.view;
	let timer = 0;
	const saver: Saver = { root, dirty: false, saving: null, flush: async () => {} };
	savers.push(saver);

	// ---- Saving ----
	// The draft's revisions this page knows (shared by the page's two copies): a save names them as its base,
	// and the server refuses it when the draft has moved on since (another tab or admin saved). Then the
	// page stops saving and offers a reload rather than overwrite their work.
	const versionId = root.dataset.deVersion ?? '';
	// A page rendered now (a load, or a view-transition swap that keeps this module) knows the draft as it is now.
	revisions.set(versionId, [root.dataset.deRev ?? '']);
	conflicts.delete(versionId);
	const setStatus = (text: string, error = false) => { status.textContent = text; status.dataset.kind = error ? 'err' : ''; };
	// Quiet status: it keeps saying "Saved" while typing; "Saving…" shows only when a save is slow. data-state
	// (dirty / saving / saved) is the exact state, for tests.
	const setState = (value: 'dirty' | 'saving' | 'saved') => { status.dataset.state = value; };
	let slow = 0;
	const stopped = () => conflicts.has(versionId);
	function conflict() {
		conflicts.add(versionId);
		clearTimeout(timer);
		for (const each of document.querySelectorAll<HTMLElement>(`[data-de-version="${versionId}"] [data-de-status]`)) {
			const reload = document.createElement('button');
			reload.type = 'button';
			reload.className = 'de-reload';
			reload.textContent = 'Reload';
			reload.title = 'Someone else saved this draft. Reload to see their version (your latest changes here aren’t saved).';
			reload.addEventListener('click', () => { savers.forEach((each) => { each.dirty = false; }); location.reload(); });
			each.replaceChildren('Changed elsewhere — ', reload);
			each.dataset.kind = 'err';
		}
	}
	async function save(): Promise<void> {
		if (stopped()) return;
		saver.dirty = false;
		const body = docJsonToMarkdown(editor.getJSON());
		const known = revisions.get(versionId)!;
		const form = new FormData();
		form.set('csrf', root.dataset.deCsrf ?? '');
		form.set('action', 'save-doc');
		form.set('version', versionId);
		form.set('base', known.join(','));
		form.set('body', body);
		form.set('anchors', JSON.stringify(api.anchors()));
		setState('saving');
		clearTimeout(slow);
		slow = window.setTimeout(() => { if (status.dataset.kind !== 'err') setStatus('Saving…'); }, 700);
		let response: Response | null = null;
		try {
			response = await fetch(location.pathname + location.search, { method: 'POST', body: form, headers: { accept: 'application/json' }, credentials: 'same-origin' });
		} catch { /* offline: below */ }
		const result = response ? await response.json().catch(() => null) as { ok: boolean; error?: string; revision?: string; conflict?: boolean } | null : null;
		clearTimeout(slow);
		if (result?.ok) {
			revisions.set(versionId, [result.revision || docRevision(body)]);
			if (!saver.dirty) { setStatus('Saved'); setState('saved'); }
			return;
		}
		saver.dirty = true;
		setState('dirty');
		if (result?.conflict) { conflict(); return; }
		if (response && (response.status === 409 || response.status === 403)) { setStatus(result?.error || 'Couldn’t save.', true); return; }
		// No answer: the save may have gone through, so the draft may now be at this body's revision too.
		if (!known.includes(docRevision(body))) revisions.set(versionId, [...known, docRevision(body)].slice(-8));
		setStatus('Offline. Retrying…', true);
		clearTimeout(timer);
		timer = window.setTimeout(queue, RETRY_AFTER);
	}
	function queue() {
		clearTimeout(timer);
		if (stopped()) return;
		if (saver.saving) { saver.saving.then(() => { if (saver.dirty) schedule(); }); return; }
		saver.saving = save().finally(() => { saver.saving = null; });
	}
	function schedule() { clearTimeout(timer); timer = window.setTimeout(queue, SAVE_AFTER); }
	saver.flush = api.flush = async () => {
		clearTimeout(timer);
		while (!stopped() && (saver.saving || saver.dirty)) {
			if (saver.saving) await saver.saving;
			else { saver.saving = save().finally(() => { saver.saving = null; }); await saver.saving; }
			if (status.dataset.kind === 'err') return;
		}
	};
	editor.on('update', () => {
		saver.dirty = true;
		setState('dirty');
		if (stopped()) return;
		schedule();
	});

	// ---- Commands (the toolbar and the bar over a selection) ----
	/** Positions of the headings the selection touches. */
	const selectedHeadings = () => {
		const { from, to } = editor.state.selection;
		const found: number[] = [];
		editor.state.doc.nodesBetween(from, to, (node, pos) => { if (node.type.name === 'heading') found.push(pos); return node.type.name !== 'heading'; });
		return found;
	};
	function toggleNumber() {
		const headings = selectedHeadings();
		if (!headings.length) return;
		const on = headings.some((pos) => !editor.state.doc.nodeAt(pos)!.attrs.numbered);
		const tr = editor.state.tr;
		for (const pos of headings) tr.setNodeAttribute(pos, 'numbered', on);
		view.dispatch(tr);
		view.focus();
	}
	/** A divider below the line the caret is on (an empty line becomes it), then a line to keep writing. */
	function insertDivider() {
		const { state } = editor;
		const { $from } = state.selection;
		const schema = state.schema;
		const top = $from.depth >= 1 ? $from.before(1) : state.selection.from;
		const block = state.doc.nodeAt(top);
		const tr = state.tr;
		if (block?.type.name === 'paragraph' && block.content.size === 0) tr.insert(top, schema.nodes.horizontalRule.create());
		else {
			const after = top + (block?.nodeSize ?? 0);
			tr.insert(after, [schema.nodes.horizontalRule.create(), schema.nodes.paragraph.create()]);
			tr.setSelection(TextSelection.create(tr.doc, after + 2));
		}
		view.dispatch(tr.scrollIntoView());
		view.focus();
	}
	function setStyle(value: string) {
		const chain = editor.chain().focus();
		if (value === 'p') { if (editor.isActive('blockquote')) chain.unsetBlockquote(); chain.setParagraph().run(); }
		else if (value === 'blockquote') { if (!editor.isActive('blockquote')) chain.clearNodes().setBlockquote().run(); }
		else setHeadingStyle(editor, ({ h2: 1, h3: 2, h4: 3 } as Record<string, 1 | 2 | 3>)[value] ?? 1);
	}
	function toggleList(type: 'bulletList' | 'orderedList') {
		const chain = editor.chain().focus();
		if (editor.isActive('heading')) chain.setParagraph();
		(type === 'bulletList' ? chain.toggleBulletList() : chain.toggleOrderedList()).run();
	}
	const COMMANDS: Record<string, () => void> = {
		bold: () => editor.chain().focus().toggleBold().run(),
		italic: () => editor.chain().focus().toggleItalic().run(),
		link: () => openLink(),
		bullets: () => toggleList('bulletList'),
		numbers: () => toggleList('orderedList'),
		divider: insertDivider,
		number: toggleNumber,
		heading: () => setStyle(editor.isActive('heading', { level: 1 }) ? 'p' : 'h2'),
	};

	// ---- The toolbar reflects the selection ----
	function reflect() {
		const level = editor.isActive('heading') ? editor.getAttributes('heading').level as number : 0;
		style.value = level ? `h${level + 1}` : editor.isActive('blockquote') ? 'blockquote' : 'p';
		const headings = selectedHeadings();
		const numbered = headings.length > 0 && headings.every((pos) => editor.state.doc.nodeAt(pos)!.attrs.numbered);
		// The list the caret is in (the innermost one), not every list around it.
		const { $from } = editor.state.selection;
		let list = '';
		for (let depth = $from.depth; depth > 0 && !list; depth -= 1) if (/^(bullet|ordered)List$/.test($from.node(depth).type.name)) list = $from.node(depth).type.name;
		for (const button of root.querySelectorAll<HTMLButtonElement>('[data-de-cmd]')) {
			const name = button.dataset.deCmd!;
			// The bar over a selection offers numbering only on a heading; the toolbar keeps its place (greyed).
			if (name === 'number') { button.disabled = !headings.length; button.hidden = !headings.length && Boolean(button.closest('.de-float')); button.classList.toggle('on', numbered); continue; }
			const on = name === 'bold' || name === 'italic' || name === 'link' ? editor.isActive(name)
				: name === 'bullets' ? list === 'bulletList' : name === 'numbers' ? list === 'orderedList'
					: name === 'heading' ? editor.isActive('heading', { level: 1 }) : false;
			button.classList.toggle('on', on);
		}
	}
	editor.on('transaction', reflect);
	reflect();

	// ---- Links: a small box under the selection; the selection is kept while typing the address ----
	let linkRange: { from: number; to: number } | null = null;
	const linkRemove = root.querySelector<HTMLButtonElement>('[data-de-link-remove]')!;
	/** The passage being linked stays marked while the address is typed (the page has lost its selection to the box). */
	function markLinking(range: { from: number; to: number } | null) {
		if (!('highlights' in CSS)) return;
		if (!range || range.from === range.to) { CSS.highlights.delete('de-linking'); return; }
		const dom = document.createRange();
		const start = view.domAtPos(range.from), end = view.domAtPos(range.to);
		dom.setStart(start.node, start.offset); dom.setEnd(end.node, end.offset);
		CSS.highlights.set('de-linking', new Highlight(dom));
	}
	function openLink() {
		const chain = editor.chain();
		if (editor.state.selection.empty && editor.isActive('link')) chain.extendMarkRange('link').run();
		const { from, to } = editor.state.selection;
		linkRange = { from, to };
		linkUrl.value = editor.getAttributes('link').href ?? '';
		linkRemove.hidden = !linkUrl.value;
		markLinking(linkRange);
		const rect = view.coordsAtPos(from), box = root.getBoundingClientRect();
		linkBox.hidden = false;
		linkBox.style.top = `${rect.bottom - box.top + 8}px`;
		linkBox.style.left = `${Math.max(0, Math.min(rect.left - box.left, box.width - linkBox.offsetWidth))}px`;
		linkUrl.focus();
		linkUrl.select();
	}
	setOpenLink(openLink);
	/** Back to the page with the selection as it was (focused now, not a frame later, so nothing reads a stale selection). */
	const backToPage = () => { view.focus(); if (linkRange) editor.commands.setTextSelection(linkRange); };
	function applyLink(remove = false) {
		if (!linkRange) return;
		const href = safeHref(linkUrl.value);
		backToPage();
		const chain = editor.chain().setTextSelection(linkRange);
		if (remove || !href) chain.extendMarkRange('link').unsetLink().run();
		else if (linkRange.from === linkRange.to) chain.insertContent(`<a href="${escapeHtml(href)}">${escapeHtml(linkUrl.value.trim())}</a>`).run();
		else chain.setLink({ href }).setTextSelection(linkRange.to).run();
		linkBox.hidden = true; linkRange = null; markLinking(null);
	}
	const closeLink = () => { linkBox.hidden = true; backToPage(); linkRange = null; markLinking(null); };
	root.querySelector('[data-de-link-apply]')!.addEventListener('click', () => applyLink());
	linkRemove.addEventListener('click', () => applyLink(true));
	linkUrl.addEventListener('keydown', (event) => {
		if (event.key === 'Enter') { event.preventDefault(); applyLink(); }
		if (event.key === 'Escape') { event.preventDefault(); closeLink(); }
	});
	linkUrl.addEventListener('blur', () => setTimeout(() => { if (!linkBox.contains(document.activeElement) && !linkBox.hidden) { linkBox.hidden = true; linkRange = null; markLinking(null); } }, 150));

	// ---- A link under the caret shows a small chip (as in Google Docs): its address (opens in a new tab), Edit, Remove.
	// Clicking a link while writing never leaves the page.
	const chip = root.querySelector<HTMLElement>('[data-de-chip]')!;
	const chipLink = chip.querySelector<HTMLAnchorElement>('a')!;
	function showChip() {
		const { selection } = editor.state;
		const href = selection.empty && view.hasFocus() && linkBox.hidden ? String(editor.getAttributes('link').href ?? '') : '';
		const range = href ? getMarkRange(selection.$from, editor.schema.marks.link) : undefined;
		chip.hidden = !range;
		if (!range) return;
		chipLink.href = href;
		chipLink.textContent = href.replace(/^(https?:\/\/|mailto:|tel:)/i, '').replace(/\/$/, '');
		const rect = view.coordsAtPos(range.from), box = root.getBoundingClientRect();
		chip.style.top = `${rect.bottom - box.top + 6}px`;
		chip.style.left = `${Math.max(0, Math.min(rect.left - box.left, box.width - chip.offsetWidth))}px`;
	}
	editor.on('selectionUpdate', showChip);
	editor.on('focus', showChip);
	editor.on('update', () => { chip.hidden = true; });
	editor.on('blur', () => { chip.hidden = true; });
	chip.addEventListener('mousedown', (event) => event.preventDefault());
	chip.querySelector('[data-de-chip-edit]')!.addEventListener('click', () => { chip.hidden = true; openLink(); });
	chip.querySelector('[data-de-chip-remove]')!.addEventListener('click', () => {
		const at = editor.state.selection.from;
		editor.chain().focus().extendMarkRange('link').unsetLink().setTextSelection(at).run();
	});

	// ---- The caret stays in view, clear of the sticky toolbar, when the keys move it (the browser alone would
	// leave it under the toolbar). A mouse or ⌘A moving the selection doesn't scroll.
	const page = view.dom;
	let scroller: HTMLElement = document.scrollingElement as HTMLElement;
	let byKeys = false;
	page.addEventListener('keydown', (event) => { byKeys = !((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a'); });
	page.addEventListener('mousedown', () => { byKeys = false; });
	page.addEventListener('touchstart', () => { byKeys = false; }, { passive: true });
	const toolbar = root.querySelector<HTMLElement>('.de-bar')!;
	// Once the page scrolls under the toolbar, a line separates it (and the comments header) from the text.
	const sentinel = document.createElement('div');
	sentinel.setAttribute('aria-hidden', 'true');
	toolbar.before(sentinel);
	const frame = toolbar.closest<HTMLElement>('.dp') ?? root;
	new IntersectionObserver(([entry]) => frame.classList.toggle('dp-stuck', !entry.isIntersecting && entry.boundingClientRect.top < 0)).observe(sentinel);
	editor.on('selectionUpdate', () => {
		if (!byKeys || !view.hasFocus()) return;
		requestAnimationFrame(() => {
			if (editor.isDestroyed) return;
			if (scroller === document.scrollingElement || !scroller.isConnected) {
				scroller = document.scrollingElement as HTMLElement;
				for (let node = page.parentElement; node; node = node.parentElement) if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) { scroller = node; break; }
			}
			const head = view.coordsAtPos(editor.state.selection.head);
			const frame = scroller === document.scrollingElement ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
			const top = Math.max(frame.top, toolbar.getBoundingClientRect().bottom) + 8, bottom = Math.min(frame.bottom, innerHeight) - 16;
			if (head.top < top) scroller.scrollTop -= top - head.top;
			else if (head.bottom > bottom) scroller.scrollTop += head.bottom - bottom;
		});
	});

	// A click anywhere on the paper (its margins, below the last line) puts the caret at the nearest spot, as on a page.
	root.querySelector('.de-paper')?.addEventListener('mousedown', (event) => {
		const mouse = event as MouseEvent;
		if (mouse.button !== 0 || page.contains(mouse.target as Node)) return;
		mouse.preventDefault();
		const box = page.getBoundingClientRect();
		const hit = view.posAtCoords({ left: Math.min(Math.max(mouse.clientX, box.left + 1), box.right - 1), top: Math.min(Math.max(mouse.clientY, box.top + 1), box.bottom - 1) });
		view.focus();
		if (hit) view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(hit.pos))));
	});

	// Toolbar buttons (and the bar over a selection) keep the selection in the page.
	for (const bar of root.querySelectorAll('[data-de-bar]')) bar.addEventListener('mousedown', (event) => { if ((event.target as Element).closest('button')) event.preventDefault(); });
	for (const button of root.querySelectorAll<HTMLButtonElement>('[data-de-cmd]')) button.addEventListener('click', () => COMMANDS[button.dataset.deCmd!]?.());
	style.addEventListener('change', () => setStyle(style.value));
}

// ---- Leaving ----
// Before leaving with unsaved text: let the save finish (links and forms), or ask (closing the tab).
const live = () => savers.filter((saver) => document.contains(saver.root));
const pending = () => live().some((saver) => saver.dirty || saver.saving);
/** Wait for every save; true when it's safe to leave (saved, or they chose to leave anyway). */
const settle = async () => {
	await Promise.all(live().map((saver) => saver.flush()));
	return !pending() || confirm('Your latest changes haven’t saved yet. Leave anyway?');
};
document.addEventListener('click', (event) => {
	const link = (event.target as Element).closest?.<HTMLAnchorElement>('a[href]');
	if (!link || !pending() || event.defaultPrevented || event.metaKey || event.ctrlKey || link.target === '_blank' || link.getAttribute('href')!.startsWith('#')) return;
	event.preventDefault();
	event.stopImmediatePropagation();
	settle().then((ok) => { if (ok) { live().forEach((saver) => { saver.dirty = false; }); location.href = link.href; } });
}, true);
document.addEventListener('submit', (event) => {
	const form = event.target as HTMLFormElement;
	if (!pending()) return;
	event.preventDefault();
	event.stopImmediatePropagation();
	const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
	settle().then((ok) => { if (ok) { live().forEach((saver) => { saver.dirty = false; }); form.requestSubmit(submitter ?? undefined); } });
}, true);
window.addEventListener('beforeunload', (event) => { if (pending()) { event.preventDefault(); event.returnValue = ''; } });
// A soft navigation away drops the page's editors.
document.addEventListener('astro:after-swap', () => {
	for (const editor of editors.splice(0)) if (!document.contains(editor.view.dom)) editor.destroy(); else editors.push(editor);
	for (let i = savers.length - 1; i >= 0; i -= 1) if (!document.contains(savers[i].root)) savers.splice(i, 1);
});

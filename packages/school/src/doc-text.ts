/**
 * School document text helpers, shared by the server and the review page's scripts
 * (so no Node imports). The Markdown is a small, safe subset: everything is escaped
 * first, then headings, paragraphs, lists, quotes, dividers, bold, italic and links are
 * added back. No raw HTML survives, and links keep only http(s), mailto, tel and #anchors.
 * A document is one Markdown body: `#` Heading 1, `##` Heading 2, `###` Heading 3, `---` a divider.
 * A heading whose text starts with a number (`# 1. Purpose`, `## 2.1 Forms`) is numbered: the number
 * is taken off the text and recomputed from where the heading sits (headingNumberer), so it's drawn,
 * never text, and the written number can't go stale.
 */

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const safeHref = (href: string) => {
	const value = href.trim();
	return /^(https?:\/\/|mailto:|tel:|#)/i.test(value) ? value : '';
};

/** Characters a backslash keeps literal (`\*` is a star, not emphasis). */
const ESCAPABLE = /\\(&gt;|[\\*_[\]#+\-.)!`])/g;

/** Inline marks on already-escaped text. */
function inline(text: string): string {
	// Escaped characters and links are set aside while bold and italic are applied, so marks never land inside an href.
	const kept: string[] = [];
	const links: string[] = [];
	const marked = text
		.replace(ESCAPABLE, (match, char: string) => { kept.push(char); return `\u0003${kept.length - 1}\u0004`; })
		.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label: string, href: string) => {
			const url = safeHref(href.replace(/&amp;/g, '&').replace(/\u0003(\d+)\u0004/g, (m, i: string) => kept[Number(i)].replace('&gt;', '>')));
			links.push(url ? `<a href="${escapeHtml(url)}"${/^https?:/i.test(url) ? ' target="_blank" rel="noopener"' : ''}>` : '');
			return `\u0000${links.length - 1}\u0001${label}\u0000/\u0001`;
		})
		.replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, '<strong><em>$1</em></strong>')
		.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<strong>$1</strong>')
		.replace(/(^|[^*])\*(?=[^\s*])([^*]+?)(?<=\S)\*(?!\*)/g, '$1<em>$2</em>')
		.replace(/(^|[^_\w])_(?=\S)([^_]+?)_(?!\w)/g, '$1<em>$2</em>');
	let open = '';
	return marked.replace(/\u0000(\d+|\/)\u0001/g, (match, key: string) => {
		if (key !== '/') { open = links[Number(key)] ?? ''; return open; }
		const close = open ? '</a>' : '';
		open = '';
		return close;
	}).replace(/\u0003(\d+)\u0004/g, (match, index: string) => kept[Number(index)]);
}

/** A line ending in an (unescaped) backslash breaks there: Markdown's hard line break. */
const HARD_BREAK = /(^|[^\\])(\\\\)*\\$/;
/** Lines of one paragraph (or list item, or quote) as inline HTML: joined by spaces, or <br> after a backslash. */
function inlineLines(lines: string[]): string {
	const text = lines.map((line, index) => index === lines.length - 1 ? line : HARD_BREAK.test(line) ? `${line.slice(0, -1).trimEnd()}\u0002` : `${line} `).join('');
	return inline(escapeHtml(text)).replace(/\u0002/g, '<br>\n');
}

// ---- Numbered headings ----

/** A heading's leading number: "1. ", "2.1 ", "3.1.2. " (a bare "2026 " is text, not a number). */
const HEADING_NUMBER = /^(?:\d+(?:\.\d+)*\.|\d+(?:\.\d+)+)\s+(?=\S)/;

/** A heading's text split from its written number, if it has one. */
export function splitHeadingNumber(text: string): { numbered: boolean; text: string } {
	const match = HEADING_NUMBER.exec(text);
	return match ? { numbered: true, text: text.slice(match[0].length) } : { numbered: false, text };
}

/**
 * Numbers for a document's headings, fed in order: `next(level, numbered)` gives a numbered heading
 * its number ('' for an unnumbered one). Only numbered headings count. A Heading 1 is "1.", "2.";
 * a Heading 2 is "1.1" under a numbered Heading 1, else just "1." (likewise a Heading 3 under a
 * Heading 2: "1.1.1"). Each heading restarts the count of the levels below it. The editor, the
 * renderer and the serializer all use this, so the page, the reader and the Markdown agree.
 */
export function headingNumberer(): (level: number, numbered: boolean) => string {
	const counts = [0, 0, 0];
	const parents: string[] = ['', '', ''];
	return (level, numbered) => {
		const at = Math.max(1, Math.min(3, level)) - 1;
		for (let below = at + 1; below < 3; below++) { counts[below] = 0; parents[below] = ''; }
		if (!numbered) { parents[at] = ''; return ''; }
		counts[at] += 1;
		const parent = at > 0 ? parents[at - 1] : '';
		const number = parent ? `${parent.replace(/\.$/, '')}.${counts[at]}` : `${counts[at]}.`;
		parents[at] = number;
		return number;
	};
}

/**
 * Markdown to safe HTML. `headingStart` sets the level a single # maps to (a document's
 * Heading 1 is an h2: the page title is the h1).
 */
export function renderMarkdown(markdown: string, headingStart = 3): string {
	const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
	const out: string[] = [];
	let paragraph: string[] = [];
	// A list, and the lists nested in it: each level is indented 2+ spaces (or a tab) more than its parent.
	let lists: List[] = [];
	let quote: string[] = [];
	const flushParagraph = () => { if (paragraph.length) out.push(`<p>${inlineLines(paragraph)}</p>`); paragraph = []; };
	const flushList = () => { if (lists.length) out.push(renderList(lists[0])); lists = []; };
	// A quote's paragraphs are split by an empty "> " line.
	const flushQuote = () => {
		const parts = quote.join('\n').split(/\n\s*\n/).map((part) => part.split('\n')).filter((part) => part.some((line) => line.trim()));
		if (parts.length) out.push(`<blockquote>${parts.map((part) => `<p>${inlineLines(part.map((line) => line.trim()))}</p>`).join('')}</blockquote>`);
		quote = [];
	};
	const flush = () => { flushParagraph(); flushList(); flushQuote(); };
	const number = headingNumberer();
	for (const raw of lines) {
		const line = raw.trimEnd();
		if (!line.trim()) { flush(); continue; }
		// A line of just a backslash is an empty line the author left (docJsonToMarkdown writes it).
		if (line.trim() === '\\' && !paragraph.length && !lists.length && !quote.length) { out.push('<p></p>'); continue; }
		// A line of three or more -, * or _ alone (spaces allowed between) is a divider.
		if (/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)) { flush(); out.push('<hr>'); continue; }
		const heading = /^(#{1,4})\s+(.+)$/.exec(line);
		if (heading) {
			flush();
			const level = Math.min(6, headingStart + heading[1].length - 1);
			const own = splitHeadingNumber(heading[2].replace(/\s+#+$/, ''));
			const n = number(heading[1].length, own.numbered);
			out.push(`<h${level}${n ? ` data-n="${n}"` : ''}>${inlineLines([own.text])}</h${level}>`);
			continue;
		}
		const item = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/.exec(line);
		if (item) {
			flushParagraph(); flushQuote();
			const tag = item[2] ? 'ul' : 'ol';
			// A numbered list counts on from its first number ("3. " starts at 3).
			const start = item[3] ? Number(item[3]) : 1;
			const indent = item[1].replace(/\t/g, '    ').length;
			let list = lists.at(-1);
			while (list && lists.length > 1 && indent < list.indent) { lists.pop(); list = lists.at(-1); }
			if (list && indent >= list.indent + 2 && list.items.length) {
				// Indented under the item before it: a list inside that item.
				const nested: List = { tag, indent, start, items: [] };
				list.items.at(-1)!.lists.push(nested);
				lists.push(nested);
			} else if (list && list.tag !== tag) {
				if (lists.length === 1) { flushList(); lists = [{ tag, indent, start, items: [] }]; }
				else { lists.pop(); const nested: List = { tag, indent, start, items: [] }; lists.at(-1)!.items.at(-1)!.lists.push(nested); lists.push(nested); }
			} else if (!list) lists = [{ tag, indent, start, items: [] }];
			lists.at(-1)!.items.push({ lines: [item[4]], lists: [] });
			continue;
		}
		const quoted = /^>\s?(.*)$/.exec(line);
		if (quoted) { flushParagraph(); flushList(); quote.push(quoted[1]); continue; }
		// A line indented under a list item continues it.
		if (lists.length && /^\s+\S/.test(raw)) { lists.at(-1)!.items.at(-1)!.lines.push(line.trim()); continue; }
		flushList(); flushQuote();
		paragraph.push(line.trim());
	}
	flush();
	return out.join('\n');
}

type List = { tag: 'ul' | 'ol'; indent: number; start: number; items: { lines: string[]; lists: List[] }[] };
const renderList = (list: List): string =>
	`<${list.tag}${list.tag === 'ol' && list.start !== 1 ? ` start="${list.start}"` : ''}>${list.items.map((item) => `<li>${inlineLines(item.lines)}${item.lists.map(renderList).join('')}</li>`).join('')}</${list.tag}>`;

/** Plain text for previews and search. */
export function markdownToPlain(markdown: string): string {
	const kept: string[] = [];
	return String(markdown ?? '')
		.replace(/\\([\\*_[\]#+\-.)!`>])/g, (match, char: string) => { kept.push(char); return `\u0003${kept.length - 1}\u0004`; }).replace(/\\$/gm, '')
		.replace(/^ {0,3}([-*_])(?: *\1){2,} *$/gm, '').replace(/^#{1,6}\s+(?:(?:\d+(?:\.\d+)*\.|\d+(?:\.\d+)+)\s+(?=\S))?/gm, '').replace(/^\s*[-*+]\s+/gm, '• ').replace(/^>\s?/gm, '')
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|__/g, '').replace(/(^|\W)[*_](\S[^*_]*?)[*_](?=\W|$)/g, '$1$2')
		.replace(/\u0003(\d+)\u0004/g, (match, index: string) => kept[Number(index)])
		.replace(/\n{3,}/g, '\n\n').trim();
}

/** A URL-safe slug; headings are matched across versions by it. */
export function slugify(title: string): string {
	return String(title ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ')
		.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
/** Collapse runs of whitespace to one space; quotes are matched on this form. */
export const normalizeSpace = (value: string) => String(value ?? '').replace(/\s+/g, ' ');

/**
 * A document's text as the reader sees it (rendered, tags dropped), whitespace collapsed: every block
 * (paragraph, list item, heading) and line break is a space. Comments anchor to it; the editor reads
 * its own document by the same rule (portal/src/scripts/doc-schema.ts docText).
 */
export function docPlainText(markdown: string): string {
	return normalizeSpace(renderMarkdown(markdown).replace(/<(?:\/?(?:p|li|ul|ol|blockquote|h\d)|br|hr)\b[^>]*>/g, ' ').replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|quot|#39);/g, (match, name: string) => ENTITIES[name])).trim();
}

/** Every start index of `quote` in `text` (both whitespace-collapsed). */
export function quoteIndexes(text: string, quote: string): number[] {
	const needle = normalizeSpace(quote).trim();
	const hay = normalizeSpace(text);
	if (!needle) return [];
	const found: number[] = [];
	for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) found.push(at);
	return found;
}

/**
 * Where a comment's quote sits in the document: the stored occurrence when it still
 * exists, else the only match. -1 means unanchored (edited away, or ambiguous).
 */
export function findQuote(text: string, quote: string, occurrence: number | null | undefined): number {
	const found = quoteIndexes(text, quote);
	if (occurrence != null && occurrence >= 0 && occurrence < found.length) return found[occurrence];
	return found.length === 1 ? found[0] : -1;
}

/**
 * The headings above each place in a document's text (docPlainText), for saying which section a
 * comment's passage is in. `text` is docPlainText(markdown); `at(index)` is the text of the nearest
 * heading (any level, without its number) at or before that index of it, '' when none. One render of
 * the body, so a page of comments costs the same as one.
 */
export function headingLocator(markdown: string): { text: string; at: (index: number) => string } {
	const MARK = '\uE000';
	const titles: string[] = [];
	const marked = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n').map((raw) => {
		const heading = /^(#{1,4})\s+(.+)$/.exec(raw.trimEnd());
		if (!heading || raw.includes(MARK)) return raw;
		const content = heading[2];
		const own = splitHeadingNumber(content.replace(/\s+#+$/, ''));
		const prefix = content.slice(0, content.length - content.replace(HEADING_NUMBER, '').length);
		titles.push(markdownToPlain(own.text).trim());
		return `${heading[1]} ${prefix}${MARK}${content.slice(prefix.length)}`;
	}).join('\n');
	const text = docPlainText(markdown);
	const withMarks = docPlainText(marked);
	const starts: number[] = [];
	let index = 0;
	for (const char of withMarks) { if (char === MARK) starts.push(index); else index += char.length; }
	// The marks must not have changed how anything else reads; if they did, say nothing rather than guess.
	const usable = starts.length === titles.length && withMarks.split(MARK).join('') === text;
	return {
		text,
		at(position) {
			if (!usable || position < 0) return '';
			let found = '';
			for (let i = 0; i < starts.length && starts[i] <= position; i += 1) found = titles[i] || found;
			return found;
		},
	};
}

// ---- Headings ----
// Nothing is stored per heading: the outline, the contents list and heading anchors (?at=<slug>)
// all come from the body's Heading 1s. A title never includes its number.

/** `number`: "1." when the heading is numbered, else ''. */
export type DocHeading = { title: string; slug: string; number: string; body: string };
const HEADING_1 = /^#\s+(.+)$/;

/** The body split on its Heading 1s (text before the first one is left out). Slugs are unique: -2, -3. */
export function docHeadings(markdown: string): DocHeading[] {
	const list: DocHeading[] = [];
	const taken = new Map<string, number>();
	const number = headingNumberer();
	let lines: string[] | null = null;
	const close = () => { if (lines && list.length) list[list.length - 1].body = lines.join('\n').trim(); };
	for (const raw of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
		const match = HEADING_1.exec(raw.trimEnd());
		if (!match) { lines?.push(raw); continue; }
		close();
		const own = splitHeadingNumber(match[1].replace(/\s+#+$/, ''));
		const title = markdownToPlain(own.text).trim();
		const base = slugify(title);
		const n = (taken.get(base) ?? 0) + 1;
		taken.set(base, n);
		list.push({ title, slug: n > 1 ? `${base}-${n}` : base, number: number(1, own.numbered), body: '' });
		lines = [];
	}
	close();
	return list;
}

/** A document body as HTML (the reader, every version's page, the editor): Heading 1s are h2s carrying `id="s-<slug>"`. */
export function renderDocHtml(markdown: string): string {
	const headings = docHeadings(markdown);
	let index = 0;
	return renderMarkdown(markdown, 2).replace(/<h2( data-n="[^"]*")?>/g, (open, n = '') => {
		const slug = headings[index++]?.slug;
		return slug ? `<h2 id="s-${escapeHtml(slug)}"${n}>` : open;
	});
}

// ---- The draft editor back to Markdown ----
// The editor (portal/src/scripts/doc-editor.ts, Tiptap) holds the document as a tree; this writes that
// tree (its getJSON() shape) as the Markdown renderMarkdown reads: heading levels 1–3 as #, ##, ###,
// numbered ones with their computed number (`## 1.1 Forms`), lists (nested two spaces a level), quotes,
// dividers, bold, italic, links and hard breaks (a line ending in \). Text that would read as Markdown
// is escaped, so what's typed is what's shown. Pure, so it runs in the browser and in tests.

/** A node of the editor's document (Tiptap's JSON). */
export type DocJson = { type: string; attrs?: Record<string, unknown>; content?: DocJson[]; text?: string; marks?: { type: string; attrs?: Record<string, unknown> }[] };
type Mark = NonNullable<DocJson['marks']>[number];

const MARKS = ['link', 'bold', 'italic'];
/** Characters that would read as Markdown inside a line. */
const escapeText = (text: string) => text.replace(/[\\*[\]]/g, '\\$&').replace(/(?<!\w)_|_(?!\w)/g, '\\_');
/** A line that would read as a heading, list item, quote or divider. */
const escapeLineStart = (line: string) => line
	.replace(/^(#+)(?=\s|$)/, '\\$1').replace(/^([-+])(?=\s|$)/, '\\$1').replace(/^-(?=(?: *-){2,} *$)/, '\\-')
	.replace(/^(\d+)([.)])(?=\s|$)/, '$1\\$2').replace(/^>/, '\\>');
const sameMark = (a: Mark, b: Mark) => a.type === b.type && (a.type !== 'link' || a.attrs?.href === b.attrs?.href);
const has = (node: DocJson, mark: Mark) => Boolean(node.marks?.some((own) => sameMark(own, mark)));

/** Wrap inner Markdown in a mark, keeping edge spaces outside it (Markdown needs `**x**`, not `** x **`). */
function wrap(inner: string, mark: Mark, touching: boolean): string {
	const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
	if (!core) return inner;
	if (mark.type === 'link') {
		const href = safeHref(String(mark.attrs?.href ?? ''));
		return href ? `${lead}[${core}](${href.replace(/[\s()]/g, (char) => encodeURIComponent(char).replace('(', '%28').replace(')', '%29'))})${trail}` : inner;
	}
	if (mark.type === 'bold') return `${lead}**${core}**${trail}`;
	// Italic next to a bold's ** is written with _, so *** never has to be read.
	const marker = touching || /^\*|\*$/.test(core) ? '_' : '*';
	return `${lead}${marker}${core}${marker}${trail}`;
}

/** Text nodes as one line of Markdown. The mark that runs longest from a node goes outermost. */
function inlineMarkdown(nodes: DocJson[], applied: string[] = [], inBold = false): string {
	let out = '';
	for (let at = 0; at < nodes.length;) {
		const pending = (nodes[at].marks ?? []).filter((mark) => MARKS.includes(mark.type) && !applied.includes(mark.type));
		if (!pending.length) { out += escapeText(nodes[at].text ?? ''); at += 1; continue; }
		let best = pending[0], end = -1;
		for (const mark of pending) {
			let stop = at;
			while (stop < nodes.length && has(nodes[stop], mark)) stop += 1;
			if (stop > end) { best = mark; end = stop; }
		}
		const inner = inlineMarkdown(nodes.slice(at, end), [...applied, best.type], best.type === 'bold');
		out += wrap(inner, best, inBold && (at === 0 || end === nodes.length));
		at = end;
	}
	return out;
}

/** A paragraph's lines: hard breaks split it, and every line but the last ends in \. */
function textblockLines(node: DocJson): string[] {
	const segments: DocJson[][] = [[]];
	for (const child of node.content ?? []) {
		if (child.type === 'hardBreak') segments.push([]);
		else if (child.type === 'text' && child.text) segments.at(-1)!.push(child);
	}
	const lines = segments.map((segment) => escapeLineStart(inlineMarkdown(segment).replace(/\s+/g, ' ').trim())).filter(Boolean);
	return lines.map((line, index) => index < lines.length - 1 ? `${line}\\` : line);
}

/** A heading's text on one line; a text that starts like a number ("1.5 hours") or ends in # stays text. */
function headingText(node: DocJson): string {
	const text = inlineMarkdown((node.content ?? []).map((child) => child.type === 'hardBreak' ? { type: 'text', text: ' ' } : child)).replace(/\s+/g, ' ').trim();
	return (HEADING_NUMBER.test(text) ? text.replace(/^(\d+)\./, '$1\\.').replace(/^(\d+) /, '$1\\. ') : text).replace(/(\s)#(#*)$/, '$1\\#$2');
}

const LISTS = new Set(['bulletList', 'orderedList']);
/** A list's lines; a list inside an item is indented two spaces more. An item with no text gives way to its lists. */
function listLines(list: DocJson, depth: number): string[] {
	const out: string[] = [];
	let count = 0;
	// A numbered list counts on from its start (a list split by a heading continues its numbers).
	const first = Number(list.attrs?.start ?? 1);
	const start = Number.isInteger(first) && first >= 0 && first < 1e9 ? first : 1;
	for (const item of list.content ?? []) {
		const lines = (item.content ?? []).filter((child) => child.type === 'paragraph').flatMap((child, index, all) => {
			const own = textblockLines(child);
			return index < all.length - 1 && own.length ? [...own.slice(0, -1), `${own.at(-1)}\\`] : own;
		});
		const inner = (item.content ?? []).filter((child) => LISTS.has(child.type));
		if (!lines.length) { for (const child of inner) out.push(...listLines(child, depth)); continue; }
		count += 1;
		const marker = list.type === 'orderedList' ? `${start + count - 1}.` : '-';
		const pad = '  '.repeat(depth);
		out.push(`${pad}${marker} ${lines[0]}`, ...lines.slice(1).map((line) => `${pad}${' '.repeat(marker.length + 1)}${line}`));
		for (const child of inner) out.push(...listLines(child, depth + 1));
	}
	return out;
}

/** An empty line the author left between blocks (renderMarkdown reads it back as an empty paragraph). */
const EMPTY_LINE = '\\';

/**
 * The editor's document as one Markdown body. Empty headings drop out; an empty paragraph between
 * blocks is kept as a line holding just `\` (blank lines at the start and end drop out).
 */
export function docJsonToMarkdown(doc: DocJson): string {
	const blocks: string[] = [];
	const number = headingNumberer();
	for (const node of doc.content ?? []) {
		if (node.type === 'paragraph') {
			const lines = textblockLines(node);
			blocks.push(lines.length ? lines.join('\n') : EMPTY_LINE);
		} else if (node.type === 'heading') {
			const text = headingText(node);
			if (!text) continue;
			const level = Math.max(1, Math.min(3, Number(node.attrs?.level) || 1));
			const n = number(level, Boolean(node.attrs?.numbered));
			blocks.push(`${'#'.repeat(level)} ${n ? `${n} ` : ''}${text}`);
		} else if (node.type === 'horizontalRule') blocks.push('---');
		else if (LISTS.has(node.type)) {
			const lines = listLines(node, 0);
			if (lines.length) blocks.push(lines.join('\n'));
		} else if (node.type === 'blockquote') {
			const parts = (node.content ?? []).map(textblockLines).filter((lines) => lines.length);
			if (parts.length) blocks.push(parts.map((lines) => lines.map((line) => `> ${line}`).join('\n')).join('\n>\n'));
		}
	}
	while (blocks[0] === EMPTY_LINE) blocks.shift();
	while (blocks.at(-1) === EMPTY_LINE) blocks.pop();
	return blocks.join('\n\n');
}

/**
 * A body with every heading's written number put right (renumbered by headingNumberer); with
 * `numberHeading1s`, every Heading 1 becomes numbered too (the move from the per-version `numbered`).
 */
export function renumberMarkdown(markdown: string, numberHeading1s = false): string {
	const number = headingNumberer();
	return String(markdown ?? '').replace(/^(#{1,4})[ \t]+(\S.*)$/gm, (line, marks: string, rest: string) => {
		const own = splitHeadingNumber(rest);
		const n = number(marks.length, own.numbered || (numberHeading1s && marks.length === 1));
		return `${marks} ${n ? `${n} ` : ''}${own.text}`;
	});
}

/**
 * A draft's revision, for saving without overwriting someone else's save: a hash of how the body renders
 * (not its exact Markdown, which the server may keep in its own spelling), so the editor knows the
 * revision its own save makes before the server answers. Pure and synchronous (cyrb53), for node and the browser.
 */
export function docRevision(markdown: string): string {
	const text = renderMarkdown(String(markdown ?? ''));
	let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return `${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}-${text.length.toString(36)}`;
}

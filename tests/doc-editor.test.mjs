import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';

// The draft editor: a version is one Markdown body, edited as a Tiptap (ProseMirror) document. The page's
// HTML reads into the editor's schema (portal/src/scripts/doc-schema.ts) and the editor's document writes back
// into the same Markdown (docJsonToMarkdown); comments find their passages in the editor by the server's text rule.
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const school = () => import('@tca/school');
const editorSchema = async () => {
	const [{ getSchema }, { DOMParser }, { docExtensions, docText }] = await Promise.all([import('@tiptap/core'), import('@tiptap/pm/model'), import('../portal/src/scripts/doc-schema.ts')]);
	const schema = getSchema(docExtensions());
	/** HTML as the editor reads it (the page's HTML, or a paste): a ProseMirror document. */
	const parse = (html) => DOMParser.fromSchema(schema).parse(parseHTML(`<html><body><div id="p">${html}</div></body></html>`).document.getElementById('p'));
	return { schema, parse, docText };
};
const text = (value, ...marks) => ({ type: 'text', text: value, ...(marks.length ? { marks: marks.map((mark) => typeof mark === 'string' ? { type: mark } : mark) } : {}) });
const para = (...content) => ({ type: 'paragraph', content });
const item = (...content) => ({ type: 'listItem', content });

test('a body survives a round trip through the editor unchanged: headings, numbers, dividers, nested lists, quotes, marks, breaks', async () => {
	const { renderDocHtml, renderMarkdown, markdownToPlain, docJsonToMarkdown, docPlainText } = await school();
	const { parse, docText } = await editorSchema();
	const body = [
		'Lead text before any heading.',
		'# 1. Attendance & Schedule',
		'Doors open at **7:45 am**. Call *the office* or see [our site](https://example.org/x). **Bold _and italic_** too.',
		'## 1.1 Late arrival',
		'- Sign in\n  - at the office\n    1. First\n    2. Second\n  - with a parent\n- Bring a note',
		'### Notes',
		'1. First\n2. Second\\\n   on two lines',
		'> Be kind.\\\n> Be brave.\n>\n> Be on time.',
		'---',
		'# Uniform <one>',
		'Navy pants.\\\nWhite shirts.',
		'---',
		'# 2. Uniform <one>',
		'Literal \\*stars\\*, \\[brackets\\], \\_under\\_ and a back\\\\slash.',
		'\\- not a list, # not a heading',
		'\\',
		'\\',
		'After two empty lines the author left.',
	].join('\n\n');
	const doc = parse(renderDocHtml(body));
	assert.equal(docJsonToMarkdown(doc.toJSON()), body, 'ids and drawn numbers on headings are ignored; empty lines are kept');
	assert.equal(docText(doc).text.trim(), docPlainText(body), 'the editor’s text is the text comments anchor to');
	assert.equal(docJsonToMarkdown(parse('').toJSON()), '', 'an empty page is an empty body');
	assert.equal(docJsonToMarkdown({ type: 'doc', content: [para(), para(text('a')), para(), para(), para(text('b')), para()] }), 'a\n\n\\\n\n\\\n\nb', 'empty lines at the start and end drop out');
	assert.equal(renderMarkdown('a\n\n\\\n\nb'), '<p>a</p>\n<p></p>\n<p>b</p>', 'a lone backslash line is an empty paragraph');
	assert.equal(docPlainText('a\n\n\\\n\nb'), 'a b');
	assert.equal(markdownToPlain('a\n\n\\\n\nb'), 'a\n\nb');
});

test('numbered headings: a written number marks one; numbers are computed, drawn and never text', async () => {
	const { renderDocHtml, docJsonToMarkdown, docHeadings, docPlainText, renumberMarkdown } = await school();
	const { parse } = await editorSchema();
	// Unnumbered Introduction; numbered sections with numbered and unnumbered subheadings, all three levels.
	const body = [
		'# Introduction', '## 1. Background', '### 1.1 Note',
		'# 1. Purpose', '## 1.1 Forms', '### 1.1.1 Who signs', '### Unnumbered', '### 1.1.2 When', '## Notes', '### 1. Under unnumbered',
		'# 2026 Calendar', '## 1. Dates', '## 1\\.5 hours',
		'# 2. Costs', '## 2.1 Fees', 'Text.',
	].join('\n\n');
	const html = renderDocHtml(body);
	assert.deepEqual([...html.matchAll(/<h(\d)([^>]*)>([^<]*)</g)].map((m) => `${m[1]}:${/data-n="([^"]*)"/.exec(m[2])?.[1] ?? ''}:${m[3]}`), [
		'2::Introduction', '3:1.:Background', '4:1.1:Note',
		'2:1.:Purpose', '3:1.1:Forms', '4:1.1.1:Who signs', '4::Unnumbered', '4:1.1.2:When', '3::Notes', '4:1.:Under unnumbered',
		'2::2026 Calendar', '3:1.:Dates', '3::1.5 hours',
		'2:2.:Costs', '3:2.1:Fees',
	], 'Heading 1s count 1., 2.; a Heading 2 is 1.1 under a numbered Heading 1, else 1.; Heading 3 likewise; "2026 Calendar" and "1.5 hours" are titles');
	assert.equal(docJsonToMarkdown(parse(html).toJSON()), body, 'a mix of numbered and unnumbered headings survives the round trip');
	assert.deepEqual(docHeadings(body).map((item) => [item.number, item.title, item.slug]), [['', 'Introduction', 'introduction'], ['1.', 'Purpose', 'purpose'], ['', '2026 Calendar', '2026-calendar'], ['2.', 'Costs', 'costs']]);
	assert.equal(docPlainText('# 1. Purpose\n\n## 1.1 Forms\n\nText'), 'Purpose Forms Text', 'numbers aren’t in the text comments anchor to');

	// The editor writes the numbers it computes from each heading's flag, whatever the page says.
	const heading = (level, numbered, title) => ({ type: 'heading', attrs: { level, numbered }, content: title ? [text(title)] : [] });
	assert.equal(docJsonToMarkdown({ type: 'doc', content: [heading(1, true, 'Purpose'), heading(2, true, 'Forms'), heading(1, false, 'Plain'), heading(2, true, 'Sub'), para(text('Para')), heading(1, true, 'Costs'), heading(3, true, '')] }),
		'# 1. Purpose\n\n## 1.1 Forms\n\n# Plain\n\n## 1. Sub\n\nPara\n\n# 2. Costs');
	assert.equal(parse('<h2 data-n="9.">A</h2><h3>B</h3>').firstChild.attrs.numbered, true, 'data-n on a heading reads as numbered');
	assert.equal(renumberMarkdown('# 5. A\n\n## 9.9 B\n\n# C\n\n## 3. D'), '# 1. A\n\n## 1.1 B\n\n# C\n\n## 1. D', 'stale written numbers are put right');
	assert.equal(renumberMarkdown('Lead\n\n# A\n\n## B\n\n# 3. C', true), 'Lead\n\n# 1. A\n\n## B\n\n# 2. C', 'numbering every Heading 1 (the move from `numbered`)');
});

test('the editor’s document becomes Markdown: marks, escapes, lists, empty blocks, unsafe links, pastes', async () => {
	const { docJsonToMarkdown, renderMarkdown } = await school();
	const { parse } = await editorSchema();
	const link = (href) => ({ type: 'link', attrs: { href } });
	const md = docJsonToMarkdown({ type: 'doc', content: [
		para(text('a '), text('bold ', 'bold'), text('both', 'bold', 'italic'), text(' it', 'italic'), text(' 5*3 [x] snake_case _x_ \\ end')),
		para(text(' padded ', 'bold'), text('x')),
		para(text('- not a list'), { type: 'hardBreak' }, text('# not heading'), { type: 'hardBreak' }, text('1. nope')),
		para(text('---')),
		para(),
		{ type: 'heading', attrs: { level: 2, numbered: false }, content: [text('1.5 hours #')] },
		{ type: 'heading', attrs: { level: 1, numbered: true }, content: [] },
		{ type: 'bulletList', content: [item(para(text('one')), { type: 'orderedList', content: [item(para(text('deep', link('https://x.org/a_(b)'))))] }), item(para()), item(para(text('two')))] },
		{ type: 'blockquote', content: [para(text('q1')), para(text('q2'))] },
		para(text('bad', link('javascript:alert(1)')), text(' and '), text('mail', link('mailto:a@b.org'))),
		{ type: 'horizontalRule' },
	] });
	assert.equal(md, [
		'a **bold _both_** *it* 5\\*3 \\[x\\] snake_case \\_x\\_ \\\\ end',
		' **padded** x'.trim(),
		'\\- not a list\\\n\\# not heading\\\n1\\. nope',
		'\\---',
		'\\',
		'## 1\\.5 hours \\#',
		'- one\n  1. [deep](https://x.org/a_%28b%29)\n- two',
		'> q1\n>\n> q2',
		'bad and [mail](mailto:a@b.org)',
		'---',
	].join('\n\n'), 'empty headings and list items drop out; an empty paragraph is an empty line (\\)');
	assert.equal(renderMarkdown(md.split('\n\n')[0]), '<p>a <strong>bold <em>both</em></strong> <em>it</em> 5*3 [x] snake_case _x_ \\ end</p>', 'what’s typed is what’s shown');
	// Pastes (Google Docs, Word) are cut down to the schema: no underline, colors, images or tables; Docs' bold-normal wrapper isn't bold.
	const pasted = parse('<b style="font-weight:normal" id="docs-internal-guid-1"><h1><span style="font-weight:400">Title</span></h1><p><span style="font-weight:700">Bold</span> <u>under</u> <span style="color:red;font-style:italic">it</span> <img src="x"></p>'
		+ '<table><tr><td>cell</td></tr></table><h5>Small</h5><ul><li><h3>Heading in a list</h3></li></ul><pre>code</pre></b>');
	assert.equal(docJsonToMarkdown(pasted.toJSON()), '# Title\n\n**Bold** under *it*\n\ncell\n\n### Small\n\n## Heading in a list\n\ncode', 'a heading can’t sit in a list: it comes out of it');
});

test('nested lists, line breaks and quotes render; every block is a space in the text comments anchor to', async () => {
	const { renderMarkdown, docPlainText } = await school();
	assert.equal(renderMarkdown('- a\n  - b\n    1. c\n  - d\n- e\n\t- tab'), '<ul><li>a<ul><li>b<ol><li>c</li></ol></li><li>d</li></ul></li><li>e<ul><li>tab</li></ul></li></ul>');
	assert.equal(renderMarkdown('1. x\n   continued\\\n   broke\n- other kind'), '<ol><li>x continued<br>\nbroke</li></ol>\n<ul><li>other kind</li></ul>');
	assert.equal(renderMarkdown('> q1\\\n> q2\n>\n> q3'), '<blockquote><p>q1<br>\nq2</p><p>q3</p></blockquote>');
	assert.equal(renderMarkdown('***both*** and **a *b* c** and \\*not\\*'), '<p><strong><em>both</em></strong> and <strong>a <em>b</em> c</strong> and *not*</p>');
	assert.equal(docPlainText('- a\n  - b\n- c\n\nline\\\nnext\n\n> q\n>\n> r'), 'a b c line next q r');
});

test('dividers render as <hr> without eating bullets; Heading 1s carry anchors', async () => {
	const { renderMarkdown, renderDocHtml, docHeadings, docPlainText } = await school();
	assert.equal(renderMarkdown('a\n\n---\n\n- b\n- c\n\n* * *\n\n___'), '<p>a</p>\n<hr>\n<ul><li>b</li><li>c</li></ul>\n<hr>\n<hr>');
	assert.equal(renderMarkdown('# One\n## Two\n### Three', 2), '<h2>One</h2>\n<h3>Two</h3>\n<h4>Three</h4>');
	const body = 'Intro\n\n# Rules **now**\n\nText\n\n## Sub\n\nMore\n\n---\n\n# Rules now\n\n# Other';
	assert.deepEqual(docHeadings(body), [
		{ title: 'Rules now', slug: 'rules-now', number: '', body: 'Text\n\n## Sub\n\nMore\n\n---' },
		{ title: 'Rules now', slug: 'rules-now-2', number: '', body: '' },
		{ title: 'Other', slug: 'other', number: '', body: '' },
	], 'Heading 1s split the body; text before the first is left out; slugs are unique');
	const html = renderDocHtml(body);
	assert.match(html, /<h2 id="s-rules-now">Rules <strong>now<\/strong><\/h2>/);
	assert.match(html, /<h2 id="s-rules-now-2">Rules now<\/h2>/);
	assert.match(html, /<h3>Sub<\/h3>/);
	assert.equal(docPlainText(body), 'Intro Rules now Text Sub More Rules now Other', 'dividers add no text');
});

dbtest('saving the whole body: drafts only, same-reading Markdown kept, numbers put right', async (t) => {
	const { db, dbReady, createDoc, saveDocDraft, docVersions, publishDocVersion, startDocDraft, DOC_BODY_MAX } = await school();
	await dbReady();
	await db()`delete from documents`;
	t.after(async () => { await db()`delete from documents`; });
	const doc = await createDoc({ title: 'Family Handbook', audience: 'families', by: 'a' });
	const current = async () => (await docVersions(doc.id)).find((item) => item.id === doc.versionId);
	assert.equal((await current()).body, '', 'a new document is an empty draft');
	assert.equal((await publishDocVersion(doc.versionId, 'a')).ok, false, 'an empty draft can’t be published');

	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Uniform\n\n* One\n* Two\n\nA wrapped\nline.\n\n# Lunch\n\nBring one.', by: 'a' })).ok);
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Uniform\n\n- One\n- Two\n\nA wrapped line.\n\n# Lunch\n\nBring one.', by: 'b' })).ok);
	const saved = await current();
	assert.equal(saved.body, '# Uniform\n\n* One\n* Two\n\nA wrapped\nline.\n\n# Lunch\n\nBring one.', 'text that reads the same keeps its stored Markdown');
	await db()`update document_versions set body_markdown = ${'# 4. Uniform\n\n* One'} where id = ${doc.versionId}`;
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# 1. Uniform\n\n- One', by: 'b' })).ok);
	assert.equal((await current()).body, '# 1. Uniform\n\n* One', 'reading the same keeps the stored spelling, but a stale written number is put right');
	await db()`update document_versions set body_markdown = ${saved.body} where id = ${doc.versionId}`;
	assert.equal((await saveDocDraft({ versionId: doc.versionId, body: 'x'.repeat(DOC_BODY_MAX + 1), by: 'b' })).ok, false, 'size cap');
	assert.equal((await saveDocDraft({ versionId: 'not-a-uuid', body: '', by: 'b' })).ok, false);

	assert.ok((await publishDocVersion(doc.versionId, 'a')).ok);
	assert.equal((await saveDocDraft({ versionId: doc.versionId, body: 'Changed', by: 'b' })).ok, false, 'a published version can’t be saved over');
	const next = await startDocDraft(doc.id, 'a');
	const copy = (await docVersions(doc.id)).find((item) => item.id === next.id);
	assert.equal(copy.body, saved.body, 'a new draft copies the body');
	assert.ok((await saveDocDraft({ versionId: next.id, body: '# Uniform\n\n- One\n- Two\n\nA wrapped line.\n\n---\n\n# Technology\n\nPhones off.', by: 'a' })).ok);
	assert.ok((await publishDocVersion(next.id, 'a')).ok);
	const third = await startDocDraft(doc.id, 'a');
	assert.ok((await saveDocDraft({ versionId: third.id, body: '# 1. Intro\n\n# 2. Uniform\n\n## 2.1 Shoes\n\n- One\n- Two\n\nA wrapped line.\n\n---\n\n# 3. Technology\n\nPhones off.', by: 'a' })).ok);
	assert.ok((await saveDocDraft({ versionId: third.id, body: '', by: 'a' })).ok, 'a draft can be emptied');
});

dbtest('two writers on one draft: a save based on an old revision is refused, never overwrites', async (t) => {
	const { db, dbReady, createDoc, saveDocDraft, docVersions, docRevision } = await school();
	await dbReady();
	await db()`delete from documents`;
	t.after(async () => { await db()`delete from documents`; });
	const doc = await createDoc({ title: 'Trips', audience: 'staff', by: 'a' });
	const body = async () => (await docVersions(doc.id)).find((item) => item.id === doc.versionId).body;
	const r0 = docRevision('');
	// Tab A saves twice in a row, each time from the revision its last save answered with.
	const a1 = await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\nOne.', by: 'a', base: [r0] });
	assert.ok(a1.ok);
	assert.equal(a1.revision, docRevision('# Trips\n\nOne.'), 'the revision is known before the answer comes');
	const a2 = await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\nOne. Two.', by: 'a', base: [a1.revision] });
	assert.ok(a2.ok, 'rapid saves from one writer never conflict');
	// Tab B opened at r0 and saves: refused, A's text stays.
	const b1 = await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\nB was here.', by: 'b', base: [r0] });
	assert.equal(b1.ok, false);
	assert.equal(b1.conflict, true);
	assert.equal(await body(), '# Trips\n\nOne. Two.', 'nothing overwritten');
	// A retry of a save whose answer was lost: the draft is already at that body.
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\nOne. Two.', by: 'a', base: [a1.revision] })).ok, 'saving what’s stored always goes through');
	// A tab whose last answer was lost knows both revisions and carries on.
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\nOne. Two. Three.', by: 'a', base: [a1.revision, a2.revision] })).ok);
	// Stored spelling kept: the revision is how it reads, so the writer's next save still matches.
	await db()`update document_versions set body_markdown = ${'# Trips\n\n* One'} where id = ${doc.versionId}`;
	const kept = await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\n- One', by: 'a', base: [docRevision('# Trips\n\n* One')] });
	assert.ok(kept.ok);
	assert.equal(await body(), '# Trips\n\n* One');
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Trips\n\n- One\n- Two', by: 'a', base: [kept.revision] })).ok, 'no false conflict after the server kept its spelling');
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: 'No base', by: 'a' })).ok, 'without a base (scripts) a save is not checked');
});

dbtest('versions made of sections convert once into one body; comments move to the version on the same passage', async (t) => {
	const { db, dbReady, convertSectionDocs, convertNumberedDocs, docThreads, docVersions } = await school();
	await dbReady();
	const sql = db();
	await sql`delete from documents`;
	t.after(async () => { await sql`delete from documents`; });
	const [docId, versionId, a, b, c] = Array.from({ length: 5 }, () => crypto.randomUUID());
	await sql`insert into documents (id, slug, title) values (${docId}, 'trips', 'Trips')`;
	await sql`insert into document_versions (id, document_id, version_number, status) values (${versionId}, ${docId}, 1, 'draft')`;
	await sql`insert into document_sections (id, version_id, slug, title, sort_order, body_markdown) values
		(${a}, ${versionId}, 'purpose', 'Purpose', 1, ${'Trips matter.\n\n# Why\n\nForms help.\n\n## Detail\n\n### Deeper'}),
		(${b}, ${versionId}, 'permission', 'Permission & Forms', 2, ${'Forms are sent. Forms come back.'}),
		(${c}, ${versionId}, 'empty', 'Empty', 3, '')`;
	const thread = async (sectionId, quote, occurrence) => {
		const id = crypto.randomUUID();
		await sql`insert into document_comments (id, section_id, author_name, body, quote, quote_occurrence) values (${id}, ${sectionId}, 'S', 'note', ${quote}, ${occurrence})`;
		return id;
	};
	const second = await thread(b, 'Forms', 1);
	const only = await thread(b, 'Forms are sent', null);
	const ambiguous = await thread(b, 'Forms', null);
	const first = await thread(a, 'Forms', 0);
	const reply = crypto.randomUUID();
	await sql`insert into document_comments (id, section_id, parent_id, author_name, body) values (${reply}, ${b}, ${second}, 'A', 'Sounds good')`;

	assert.equal(await sql.begin((tx) => convertSectionDocs(tx)), 1);
	assert.equal((await sql`select numbered from document_versions where id = ${versionId}`)[0].numbered, true, 'converted sections read numbered');
	assert.equal(await sql.begin((tx) => convertNumberedDocs(tx)), 1);
	const [version] = (await docVersions(docId));
	assert.equal(version.body, '# 1. Purpose\n\nTrips matter.\n\n## Why\n\nForms help.\n\n### Detail\n\n#### Deeper\n\n---\n\n# 2. Permission & Forms\n\nForms are sent. Forms come back.\n\n---\n\n# 3. Empty', 'a numbered version’s Heading 1s get their numbers written in');
	assert.equal((await sql`select numbered from document_versions where id = ${versionId}`)[0].numbered, false);
	// Whole text: "Purpose Trips matter. Why Forms(0) help. Detail Deeper Permission & Forms(1) Forms(2) are sent. Forms(3) come back. Empty"
	const rows = new Map((await sql`select id, version_id, quote_occurrence from document_comments`).map((row) => [String(row.id), row]));
	assert.ok([...rows.values()].every((row) => String(row.version_id) === versionId), 'every comment, replies too, moves to the version');
	assert.equal(rows.get(second).quote_occurrence, 3, 'the section’s 2nd “Forms” is the document’s 4th (the heading’s doesn’t count for the section)');
	assert.equal(rows.get(first).quote_occurrence, 0);
	assert.equal(rows.get(only).quote_occurrence, 0, 'a quote that was the only match keeps it');
	assert.equal(rows.get(ambiguous).quote_occurrence, null, 'ambiguous in its section: unknown');
	const threads = await docThreads(versionId);
	assert.deepEqual(threads.map((item) => [item.id, item.anchored]), [[ambiguous, false], [first, true], [only, true], [second, true]], 'loose first, then in document order');
	assert.equal(threads.find((item) => item.id === second).replies[0].body, 'Sounds good');

	assert.equal(await sql.begin((tx) => convertSectionDocs(tx)), 0, 'idempotent: a converted version is left alone');
	assert.equal(await sql.begin((tx) => convertNumberedDocs(tx)), 0, 'idempotent: numbers are written once');
	assert.equal((await docVersions(docId))[0].body, version.body);
	assert.equal((await sql`select count(*)::int as n from document_sections where version_id = ${versionId}`)[0].n, 3, 'the sections are kept');
});

test('the phone copy keeps heading anchors findable: the layout suffixes id/for/form with -m', async () => {
	const { readFileSync } = await import('node:fs');
	const { mobileIds } = await import('../portal/src/lib/mobile-ids.ts');
	assert.match(readFileSync(new URL('../portal/src/layouts/PortalLayout.astro', import.meta.url), 'utf8'), /mobileIds\(content/, 'the layout uses mobileIds');
	assert.equal(
		mobileIds('<h2 id="s-a">A</h2><label for="x" data-for="kind"></label><button form="f">'),
		'<h2 id="s-a-m">A</h2><label for="x-m" data-for="kind"></label><button form="f-m">',
	);
	// A React island keeps React's own ids: a prefix of its own (identifierPrefix), the server's ids rewritten to match.
	assert.equal(
		mobileIds('<p id="a"></p><astro-island uid="u1" prefix="r1" props="{}"><div id="tabs:_r1R_0_" aria-controls="tabs:_r1R_0_:content-x"><a href="#" id="t-_r1R_1_">x</a></div></astro-island><i for="b"></i>'),
		'<p id="a-m"></p><astro-island uid="u1m" prefix="r1m" props="{}"><div id="tabs:_r1mR_0_" aria-controls="tabs:_r1mR_0_:content-x"><a href="#" id="t-_r1mR_1_">x</a></div></astro-island><i for="b-m"></i>',
	);
	assert.match(readFileSync(new URL('../portal/src/scripts/doc-jump.ts', import.meta.url), 'utf8'), /\[id="s-\$\{[^}]+\}-m"\]/, 'doc-jump finds the -m copy');
	for (const path of ['../portal/src/scripts/doc-review.ts', '../portal/src/components/pages/docs/DocReader.astro']) {
		assert.match(readFileSync(new URL(path, import.meta.url), 'utf8'), /import '[./]+scripts\/doc-jump'|import '\.\/doc-jump'/, `${path} uses doc-jump`);
	}
});

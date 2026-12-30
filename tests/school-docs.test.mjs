import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

// School documents (handbook, policies, procedures): safe Markdown, one version lifecycle (any cadence)
// per document, comments anchored to passages, idempotent imports, and who can do what.
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const school = () => import('@tca/school');

test('document Markdown renders a safe subset', async () => {
	const { renderMarkdown } = await school();
	const html = renderMarkdown('# Rules <b>now</b>\n\nHi **there** _you_ <script>alert(1)</script> [ok](https://x.org) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>\n\n- one\n- two\n\n1. first\n\n> quoted');
	assert.match(html, /<h3>Rules &lt;b&gt;now&lt;\/b&gt;<\/h3>/);
	assert.match(html, /<strong>there<\/strong> <em>you<\/em>/);
	assert.doesNotMatch(html, /<script|<img|javascript:|onerror="/i, 'no raw HTML or script links survive');
	assert.match(html, /<a href="https:\/\/x.org" target="_blank" rel="noopener">ok<\/a>/);
	assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
	assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
	assert.doesNotMatch(renderMarkdown('[x](https://a.org/-_b_-)'), /<em>/, 'emphasis never lands inside a link');
});

test('quote anchoring uses the rendered text', async () => {
	const { slugify, docPlainText, findQuote, quoteIndexes } = await school();
	assert.equal(slugify('Uniform & Dress Code'), 'uniform-and-dress-code');
	const text = docPlainText('Call **the office**.\n\n- Tell the office\n- early');
	assert.equal(text, 'Call the office. Tell the office early', 'tags drop out; every block (list items too) is a space, as the editor reads it');
	assert.deepEqual(quoteIndexes(text, 'the  office'), [5, 22], 'whitespace is collapsed before matching');
	assert.equal(findQuote(text, 'the office', 1), 22, 'the stored occurrence picks the match');
	assert.equal(findQuote(text, 'the office', null), -1, 'an ambiguous quote without an occurrence is unanchored');
	assert.equal(findQuote(text, 'Call the', null), 0, 'a unique quote anchors without an occurrence');
	assert.equal(findQuote(text, 'nowhere', 0), -1);
});

async function fresh(t) {
	const { db, dbReady } = await school();
	await dbReady();
	await db()`delete from documents`;
	t.after(async () => { await db()`delete from documents`; });
	return db();
}

dbtest('every document has the same lifecycle: draft, publish, new draft cloned as the next version, previous archived', async (t) => {
	const sql = await fresh(t);
	const { createDoc, startDocDraft, publishDocVersion, saveDocDraft, publishedDoc, docVersions, deleteDocDraft, listDocs, listPublishedDocs } = await school();
	const handbook = await createDoc({ title: 'Family Handbook', audience: 'families', by: 'a' });
	const trips = await createDoc({ title: 'Field Trip Policy', audience: 'families', by: 'a' });
	const staff = await createDoc({ title: 'Staff Procedures', audience: 'staff', by: 'a' });
	assert.ok(handbook.ok && trips.ok && staff.ok);
	assert.equal(handbook.slug, 'family-handbook');
	assert.equal((await createDoc({ title: 'Family Handbook', audience: 'families', by: 'a' })).slug, 'family-handbook-2', 'slugs stay unique');
	assert.equal((await startDocDraft(handbook.id, 'a')).ok, false, 'a new document starts with its draft; only one draft at a time');
	assert.equal((await publishDocVersion(handbook.versionId, 'a')).ok, false, 'an empty draft can’t be published');

	const v1 = '# Attendance & Schedule\n\nDoors open at 7:45 am.\n\n# Uniform\n\nNavy pants.';
	for (const doc of [handbook, trips, staff]) {
		assert.ok((await saveDocDraft({ versionId: doc.versionId, body: v1, by: 'a' })).ok);
		assert.ok((await publishDocVersion(doc.versionId, 'admin@example.com')).ok, 'each document publishes on its own');
	}
	const [row] = await sql`select version_number, label, status from document_versions where id = ${handbook.versionId}`;
	assert.deepEqual([row.version_number, row.label, row.status], [1, '', 'published'], 'v1, no label required');
	assert.equal((await saveDocDraft({ versionId: handbook.versionId, body: 'Y', by: 'x' })).ok, false, 'published text is frozen');

	const next = await startDocDraft(handbook.id, 'a');
	assert.ok(next.ok);
	assert.equal((await docVersions(handbook.id)).find((item) => item.id === next.id).body, v1, 'the draft copies the published text');
	const [draftRow] = await sql`select version_number, created_from_version_id from document_versions where id = ${next.id}`;
	assert.deepEqual([draftRow.version_number, String(draftRow.created_from_version_id)], [2, handbook.versionId], 'the next number, copied from the published version');
	assert.ok((await saveDocDraft({ versionId: next.id, body: '# Uniform\n\nNavy pants.\n\n# Attendance & Schedule\n\nDoors open at 7:30 am.\n\n# Technology\n\nPhones off.', by: 'a' })).ok);
	assert.equal((await publishedDoc('family-handbook')).version.body, v1, 'readers never see the draft');
	const summary = (await listDocs()).find((doc) => doc.id === handbook.id);
	assert.equal(summary.published.id, handbook.versionId); assert.equal(summary.draft.id, next.id);
	// Drafting the handbook leaves the field trip policy alone.
	assert.equal((await startDocDraft(handbook.id, 'a')).ok, false);
	const tripsDraft = await startDocDraft(trips.id, 'a');
	assert.ok(tripsDraft.ok, 'another document can have its own draft at the same time');
	assert.ok((await deleteDocDraft(tripsDraft.id)).ok);

	const live = await publishDocVersion(next.id, 'admin@example.com');
	assert.ok(live.ok); assert.equal(live.archivedId, handbook.versionId);
	assert.deepEqual((await docVersions(handbook.id)).map((item) => item.status), ['published', 'archived']);
	assert.equal((await publishedDoc('field-trip-policy')).version.id, trips.versionId, 'publishing one document doesn’t touch another');
	assert.equal((await publishDocVersion(handbook.versionId, 'a')).ok, false, 'an archived version can’t be republished');
	assert.equal((await deleteDocDraft(next.id)).ok, false, 'only drafts can be deleted');
	await assert.rejects(sql`insert into document_versions (id, document_id, status) values (gen_random_uuid(), ${handbook.id}, 'published')`, 'one published version per document');
	assert.deepEqual((await listPublishedDocs(['families'])).map((doc) => doc.slug), ['family-handbook', 'field-trip-policy'], 'families never list staff documents');
	assert.deepEqual((await listPublishedDocs(['families', 'staff'])).map((doc) => doc.slug).sort(), ['family-handbook', 'field-trip-policy', 'staff-procedures']);
	const [mail] = await sql`select count(*)::int as n from email_log where at > now() - interval '5 minutes' and template ilike '%document%'
		and subject in ('New document: Family Handbook', 'New document: Field Trip Policy', 'New document: Staff Procedures')`;
	assert.equal(mail.n, 0, 'publishing emails no one');
});

dbtest('versions follow any cadence: many drafts and publishes in a row, labels optional', async (t) => {
	await fresh(t);
	const { createDoc, saveDocDraft, publishDocVersion, startDocDraft, docVersions, setDocVersionLabel, publishedDoc, versionName, listPublishedDocs } = await school();
	const doc = await createDoc({ title: 'Lunch Menu', audience: 'families', by: 'a' });
	await saveDocDraft({ versionId: doc.versionId, body: '# Monday\n\nSoup.', by: 'a' });
	assert.ok((await publishDocVersion(doc.versionId, 'a')).ok);
	// Five more versions the same day: no school year, no date in the way.
	for (let i = 2; i <= 6; i += 1) {
		const draft = await startDocDraft(doc.id, 'a');
		assert.ok(draft.ok, `draft ${i}`);
		assert.ok((await saveDocDraft({ versionId: draft.id, body: `# Monday\n\nSoup ${i}.`, by: 'a' })).ok);
		assert.ok((await publishDocVersion(draft.id, 'a')).ok, `publish ${i}`);
	}
	const versions = await docVersions(doc.id);
	assert.deepEqual(versions.map((item) => `${versionName(item)}:${item.status}`), ['v6:published', 'v5:archived', 'v4:archived', 'v3:archived', 'v2:archived', 'v1:archived']);
	assert.equal((await publishedDoc('lunch-menu')).version.body, '# Monday\n\nSoup 6.');
	assert.equal(versions[0].label, '', 'labels are blank unless set');
	assert.ok((await setDocVersionLabel(versions[0].id, '  Spring 2027  ')).ok);
	assert.ok((await setDocVersionLabel(versions[3].id, '2026–27 School Year')).ok, 'any version can carry a label, archived too');
	assert.equal((await listPublishedDocs()).find((item) => item.slug === 'lunch-menu').version.label, 'Spring 2027');
	assert.ok((await setDocVersionLabel(versions[0].id, '')).ok, 'and it can be cleared');
	assert.equal((await docVersions(doc.id))[0].label, '');
	assert.equal((await setDocVersionLabel('not-a-uuid', 'x')).ok, false);
});

dbtest('saving the draft with the editor\'s anchors keeps edited (and resolved) passages found', async (t) => {
	await fresh(t);
	const { createDoc, saveDocDraft, addDocComment, setDocThreadStatus, docThreads } = await school();
	const doc = await createDoc({ title: 'Anchors', audience: 'families', by: 'a' });
	await saveDocDraft({ versionId: doc.versionId, body: '# Health\n\nStay home with a fever of 100 degrees.', by: 'a' });
	const author = { name: 'Claire Bennett', email: 'staff@example.com' };
	const thread = await addDocComment({ versionId: doc.versionId, body: '100.4?', quote: '100 degrees', author });
	assert.ok(thread.ok);
	await setDocThreadStatus(thread.id, 'resolved', 'a');
	// The passage is edited (the editor's highlight follows it) and saved with where it went.
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Health\n\nStay home with a fever of 100.4 degrees.', by: 'a',
		anchors: [{ id: thread.id, quote: '100.4 degrees', occurrence: 0 }] })).ok);
	let [found] = await docThreads(doc.versionId, 'resolved');
	assert.deepEqual([found.quote, found.quoteOccurrence, found.anchored], ['100.4 degrees', 0, true], 'still found after the edit, resolved or not');
	// An anchor that isn't in the saved text (or names another thread) changes nothing.
	assert.ok((await saveDocDraft({ versionId: doc.versionId, body: '# Health\n\nStay home with a fever of 100.4 degrees.', by: 'a',
		anchors: [{ id: thread.id, quote: 'not there', occurrence: 0 }, { id: '00000000-0000-4000-8000-000000000000', quote: 'Health', occurrence: 0 }] })).ok);
	[found] = await docThreads(doc.versionId, 'resolved');
	assert.equal(found.quote, '100.4 degrees');
	// Without anchors (an older tab), an edit away from the quote loses it, as before.
	await saveDocDraft({ versionId: doc.versionId, body: '# Health\n\nStay home with a fever.', by: 'a' });
	[found] = await docThreads(doc.versionId, 'resolved');
	assert.equal(found.anchored, false);
});

dbtest('comments anchor to a passage, follow the text, and import idempotently', async (t) => {
	await fresh(t);
	const { createDoc, saveDocDraft, publishDocVersion, startDocDraft, addDocComment, setDocThreadStatus, docThreads, importDocComment, listDocs } = await school();
	const doc = await createDoc({ title: 'Family Handbook', audience: 'families', by: 'a' });
	await saveDocDraft({ versionId: doc.versionId, body: '# Attendance\n\nCall **the office** by 8:30.\n\n- Sign in at the office\n- Bring a note', by: 'a' });
	await publishDocVersion(doc.versionId, 'a');
	const draft = await startDocDraft(doc.id, 'a');
	const author = { name: 'Claire Bennett', email: 'Staff@Example.com' };

	assert.equal((await addDocComment({ versionId: draft.id, body: '  ', author })).ok, false);
	assert.equal((await addDocComment({ versionId: draft.id, body: 'Hm', quote: 'not in the text', author })).ok, false, 'a quote must be in the text');
	const second = await addDocComment({ versionId: draft.id, body: 'Which office?', quote: 'the office', occurrence: 1, author });
	assert.ok(second.ok);
	const unique = await addDocComment({ versionId: draft.id, body: 'Earlier?', quote: 'by 8:30', occurrence: 7, author });
	assert.ok(unique.ok);
	let threads = await docThreads(draft.id);
	assert.deepEqual(threads.map((item) => [item.quote, item.quoteOccurrence, item.anchored]), [['by 8:30', 0, true], ['the office', 1, true]], 'ordered by position; a bad occurrence falls back to the only match');
	assert.equal(threads[1].authorEmail, 'staff@example.com');

	const reply = await addDocComment({ versionId: draft.id, parentId: second.id, body: 'The front office.', author: { name: 'Morgan Ellis', email: 'admin@example.com' } });
	assert.ok(reply.ok); assert.equal(reply.threadId, second.id);
	assert.equal((await listDocs()).find((item) => item.id === doc.id).openComments, 2, 'a reply isn’t its own thread');
	assert.ok((await setDocThreadStatus(second.id, 'resolved', 'admin@example.com')).ok);
	assert.equal((await docThreads(draft.id, 'open')).length, 1);
	assert.equal((await setDocThreadStatus(reply.id, 'resolved', 'x')).ok, false, 'status lives on the thread');
	await addDocComment({ versionId: draft.id, parentId: second.id, body: 'One more thing', author });
	assert.equal((await docThreads(draft.id, 'open')).length, 2, 'replying reopens a resolved thread');

	// Editing the passage away leaves the thread unanchored ("Passage not found", at the top).
	await saveDocDraft({ versionId: draft.id, body: '# Attendance\n\nEmail the front desk by 8:30.', by: 'a' });
	threads = await docThreads(draft.id);
	assert.deepEqual(threads.map((item) => [item.quote, item.anchored]), [['the office', false], ['by 8:30', true]], 'an unanchored thread sits at the top');

	const item = { documentSlug: 'family-handbook', externalId: 'gdoc-1', source: 'gdoc', authorName: 'Reviewer', body: 'Imported', quote: 'front desk', createdAt: '2026-11-01T15:00:00Z', resolved: true, resolvedBy: 'Reviewer' };
	const first = await importDocComment(item);
	assert.ok(first.ok && first.created);
	const again = await importDocComment(item);
	assert.ok(again.ok && !again.created); assert.equal(again.id, first.id, 'importing twice doesn’t duplicate');
	assert.ok((await importDocComment({ ...item, externalId: 'gdoc-1-r1', parentExternalId: 'gdoc-1', body: 'Imported reply' })).ok);
	assert.equal((await importDocComment({ ...item, externalId: 'gdoc-2', documentSlug: 'missing' })).ok, false);
	assert.equal((await importDocComment({ ...item, externalId: 'gdoc-3', parentExternalId: 'nope' })).ok, false, 'replies need their thread first');
	const imported = (await docThreads(draft.id, 'resolved')).find((row) => row.id === first.id);
	assert.equal(imported.replies.length, 1); assert.equal(imported.anchored, true); assert.equal(imported.createdAt.slice(0, 10), '2026-11-01');

	await publishDocVersion(draft.id, 'a');
	assert.equal((await addDocComment({ versionId: doc.versionId, body: 'Late note', author })).ok, false, 'archived versions take no comments');
});

dbtest('only a draft takes comments: published and archived versions refuse every comment change', async (t) => {
	await fresh(t);
	const { createDoc, saveDocDraft, publishDocVersion, startDocDraft, addDocComment, setDocThreadStatus, docThreads, importDocComment, commentLock, db } = await school();
	const doc = await createDoc({ title: 'Family Handbook', audience: 'families', by: 'a' });
	await saveDocDraft({ versionId: doc.versionId, body: '# Attendance\n\nCall the office by 8:30.', by: 'a' });
	const author = { name: 'Claire Bennett', email: 'staff@example.com' };
	// A thread made while v1 was a draft, then v1 is published with it.
	const early = await addDocComment({ versionId: doc.versionId, body: 'Before publishing', author });
	assert.ok(early.ok, 'a draft takes comments');
	assert.ok((await publishDocVersion(doc.versionId, 'a')).ok);
	const item = { documentSlug: doc.slug, externalId: 'gdoc-p1', source: 'gdoc', authorName: 'Reviewer', body: 'Imported', quote: 'the office' };

	const refuses = async (threadId, versionId, state) => {
		const reason = new RegExp(`${state === 'published' ? 'Published' : 'Archived'} versions are read-only`);
		const fresh = await addDocComment({ versionId, body: 'Late note', quote: 'the office', author });
		assert.equal(fresh.ok, false, `${state}: no new comment`); assert.match(fresh.error, reason);
		const reply = await addDocComment({ versionId, parentId: threadId, body: 'Late reply', author });
		assert.equal(reply.ok, false, `${state}: no reply`); assert.match(reply.error, reason);
		for (const status of ['resolved', 'open']) {
			const change = await setDocThreadStatus(threadId, status, 'admin@example.com');
			assert.equal(change.ok, false, `${state}: can’t ${status === 'open' ? 'reopen' : 'resolve'}`); assert.match(change.error, reason);
		}
		const imported = await importDocComment({ ...item, versionId });
		assert.equal(imported.ok, false, `${state}: no import into it`);
	};

	// Published: nothing changes, and no draft means an import by slug has nowhere to go.
	await refuses(early.id, doc.versionId, 'published');
	const noDraft = await importDocComment(item);
	assert.equal(noDraft.ok, false); assert.match(noDraft.error, /Start a draft/);

	// Resolved on the published version stays as it was (the refused reopen didn't land).
	const [{ count }] = await db()`select count(*)::int as count from document_comments where version_id = ${doc.versionId}`;
	assert.equal(count, 1, 'refused comments and replies wrote nothing');

	// A new draft takes comments; by slug, imports go to the draft.
	const draft = await startDocDraft(doc.id, 'a');
	const onDraft = await addDocComment({ versionId: draft.id, body: 'On the draft', quote: 'the office', author });
	assert.ok(onDraft.ok);
	assert.ok((await addDocComment({ versionId: draft.id, parentId: onDraft.id, body: 'Reply', author })).ok);
	assert.ok((await setDocThreadStatus(onDraft.id, 'resolved', 'admin@example.com')).ok);
	assert.ok((await setDocThreadStatus(onDraft.id, 'open', 'admin@example.com')).ok, 'a draft thread reopens');
	const toDraft = await importDocComment(item);
	assert.ok(toDraft.ok && toDraft.created);
	assert.ok((await docThreads(draft.id)).some((thread) => thread.id === toDraft.id), 'an import by slug lands on the draft');

	// Archived (v1 after v2 is published): still nothing changes.
	assert.ok((await publishDocVersion(draft.id, 'a')).ok);
	await refuses(early.id, doc.versionId, 'archived');
	await refuses(onDraft.id, draft.id, 'published');

	assert.equal(commentLock('draft'), null);
	assert.match(commentLock('published'), /read-only/);
	assert.match(commentLock('archived'), /read-only/);
	assert.match(commentLock(undefined), /gone/);
});

test('the review page enforces draft-only comments on the server and shows published versions clean', () => {
	const loader = read('portal/src/lib/pages/doc-review.ts');
	assert.match(loader, /comment: async \(form\) => \{\n\t\t\tconst locked = draftOnly\(form\);\n\t\t\tif \(locked\) return locked;/, 'commenting checks the version first');
	assert.match(loader, /'thread-status': async \(form\) => \{\n\t\t\tconst locked = draftOnly\(form\);\n\t\t\tif \(locked\) return locked;/, 'resolving and reopening check the version first');
	assert.match(loader, /const allThreads = version && commenting \? await docThreads\(version\.id\) : \[\];/, 'published and archived versions don’t load comments');
	const page = read('portal/src/pages/staff/documents/[slug].astro');
	assert.doesNotMatch(page, /Reader view/);
	assert.match(page, /RouteTabs [^\n]*label="Versions"/, 'the version tabs lead from a published version to the open draft');
	assert.match(page, /\{admin && !draft && <form method="post">[^\n]*value="start-draft"[^\n]*>New draft<\/button>/, 'admins start a draft from the header when none is open');
	assert.match(page, /<DocPage [^>]*editable=\{editable\} commenting=\{commenting\}/, 'every version is the same page; only a draft is editable or commented on');
	const docPage = read('portal/src/components/pages/docs/DocPage.astro');
	assert.match(docPage, /\{commenting && <CommentRail /);
	assert.match(docPage, /data-sd-root=\{commenting \? '' : undefined\}/, 'the select-to-comment script binds only on a draft');
	assert.match(docPage, /data-de-root=\{editable \? '' : undefined\}/, 'only an editable draft carries the editor’s root');
	assert.doesNotMatch(docPage, /contenteditable/, 'the page is made editable by the editor, not the markup');
	assert.match(read('portal/src/scripts/doc-editor.ts'), /const editable = root\.hasAttribute\('data-de-root'\);/, 'the editor is editable only on that root (staff get a read-only one)');
});

test('only admins change documents; staff comment; families read published family documents', () => {
	const loader = read('portal/src/lib/pages/doc-review.ts');
	for (const action of ['start-draft', 'label', 'publish', 'delete-draft']) {
		assert.match(loader, new RegExp(`'?${action}'?: async \\([^)]*\\) => \\{\\n\\t\\t\\tif \\(!admin\\) return needAdmin\\(\\);`), `${action} checks admin first`);
	}
	assert.match(loader, /'save-doc': async \(form\) => \{\n[^\n]+\n\t\t\tif \(!admin\) return json\(\{ ok: false, error: 'Only admins can change documents\.' \}, 403\);/, 'the editor’s autosave checks admin first');
	assert.match(loader, /status: 403/);
	assert.match(loader, /const editable = admin && version\?\.status === 'draft'/, 'the editor opens only for admins on the draft');
	assert.match(loader, /versions0\.some\(\(item\) => item\.id === id\)/, 'actions only touch this document’s versions');
	const list = read('portal/src/pages/staff/documents/index.astro');
	assert.match(list, /'new-document': async \(form\) => \{\n\t\tif \(!admin\) return \{ error: 'Only admins can add documents\.', status: 403 \};/);
	const middleware = read('portal/src/middleware.ts');
	assert.match(middleware, /path === '\/staff' \|\| path\.startsWith\('\/staff\/'\)\) && !context\.locals\.roles\.includes\('staff'\) && !context\.locals\.roles\.includes\('admin'\)/, '/staff/documents is staff and admins only');
	const reader = read('portal/src/pages/documents/[slug].astro');
	assert.match(reader, /publishedDoc\(/);
	assert.match(reader, /!canSee\(\{ kind: 'page', audience: found\.doc\.audience \}, family \? \{ id: family\.id, roles \} : null\)\) return new Response\(null, \{ status: 404 \}\)/, 'the shared rule hides staff documents from families and family documents from prospects (signed out: Public only)');
	assert.doesNotMatch(reader, /docThreads|docVersions|CommentRail/, 'readers never load drafts or comments');
	// The reading list loads both audiences and keeps only what the shared rule allows.
	const list2 = read('portal/src/lib/pages/reading-list.ts');
	assert.match(list2, /listPublishedDocs\(\['public', 'families', 'staff'\]\)/);
	assert.match(list2, /inReadingList\(\{ kind: 'page', audience: doc\.audience \}, viewer\)/);
	// Admin › Documents creates written documents too, admins only (the /admin middleware gate).
	assert.match(read('portal/src/lib/pages/documents.ts'), /'new-document': async \(form\) => \{\n\t\t\tconst outcome = await createDoc\(/);
	// Board-only sessions are let through only for what lib/board-access.ts allows (tests/board-role.test.mjs).
	assert.match(middleware, /if \(path\.startsWith\('\/admin'\) && !adminSession && !\(boardSession && adminPath\)\) return context\.redirect\('\/no-access'\)/);
	assert.doesNotMatch(read('packages/school/src/school-docs.ts'), /sendEmail|sendTemplate|notifyStaff|notifyDocument/, 'nothing in school-docs sends email (only the opt-in at publish, in the page)');
});

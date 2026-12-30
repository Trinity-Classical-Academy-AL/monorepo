import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Comments on a document draft: their authors edit and delete them (admins may delete any), each
// thread remembers the heading its passage was under (anchor_heading), and a card whose words were
// edited away keeps its original quote. See school-docs.ts (editDocComment, deleteDocComment,
// docThreads) and components/pages/docs/CommentRail.astro.
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const school = () => import('@tca/school');

const BODY = '# 1. Attendance Policy\n\nDoors open at 7:45 am.\n\n## Tardies\n\nA student who arrives after 8:00 is tardy.\n\n# Uniform\n\nNavy pants. Doors open early on Fridays.';
const ME = { name: 'Claire Bennett', email: 'Staff@Example.com' };
const OTHER = { name: 'Morgan Ellis', email: 'admin@example.com' };

async function draft(t) {
	const { db, dbReady, createDoc, saveDocDraft } = await school();
	await dbReady();
	const sql = db();
	const made = await createDoc({ title: `Comments UX ${randomUUID()}`, audience: 'staff', by: 'test' });
	assert.ok(made.ok);
	t.after(async () => { await sql`delete from documents where id = ${made.id}`; });
	assert.ok((await saveDocDraft({ versionId: made.versionId, body: BODY, by: 'test' })).ok);
	return { sql, versionId: made.versionId, documentId: made.id };
}

test('headingLocator names the nearest heading at or before a place in the text', async () => {
	const { headingLocator, quoteIndexes } = await school();
	const locate = headingLocator(BODY);
	const at = (quote, n = 0) => locate.at(quoteIndexes(locate.text, quote)[n]);
	assert.equal(at('Doors open at'), 'Attendance Policy', 'the number is drawn, not part of the heading');
	assert.equal(at('arrives after'), 'Tardies', 'a Heading 2 counts');
	assert.equal(at('Navy pants'), 'Uniform');
	assert.equal(at('Doors open', 1), 'Uniform', 'which occurrence matters');
	assert.equal(at('Tardies'), 'Tardies', 'a quote of the heading itself is in it');
	assert.equal(headingLocator('No headings here.').at(0), '');
	assert.equal(locate.at(-1), '');
});

dbtest('a comment remembers the heading its passage is under', async (t) => {
	const { versionId } = await draft(t);
	const { addDocComment, docThreads } = await school();
	const made = await addDocComment({ versionId, body: 'Is 8:00 right?', quote: 'arrives after 8:00', author: ME });
	assert.ok(made.ok);
	const second = await addDocComment({ versionId, body: 'Fridays too?', quote: 'Doors open', occurrence: 1, author: ME });
	assert.ok(second.ok);
	const reply = await addDocComment({ versionId, parentId: made.id, body: 'Yes', author: OTHER });
	assert.ok(reply.ok);
	const threads = await docThreads(versionId);
	assert.equal(threads.find((item) => item.id === made.id).anchorHeading, 'Tardies');
	assert.equal(threads.find((item) => item.id === second.id).anchorHeading, 'Uniform', 'the second "Doors open" is under Uniform');
	assert.equal(threads.find((item) => item.id === made.id).replies[0].editedAt, '', 'never edited');
});

dbtest('existing threads get their heading once: from the quote, else the old section title', async (t) => {
	const { sql, versionId } = await draft(t);
	const { docThreads, saveDocDraft } = await school();
	const sectionId = randomUUID();
	await sql`insert into document_sections (id, version_id, slug, title, sort_order, body_markdown) values (${sectionId}, ${versionId}, 'dress-code', 'Dress Code', 0, '')`;
	const inBody = randomUUID(), gone = randomUUID(), nothing = randomUUID();
	await sql`insert into document_comments (id, version_id, author_email, body, quote, quote_occurrence) values (${inBody}, ${versionId}, 'x@example.com', 'a', 'Navy pants', 0)`;
	await sql`insert into document_comments (id, version_id, section_id, author_email, body, quote) values (${gone}, ${versionId}, ${sectionId}, 'x@example.com', 'b', 'words long since edited away')`;
	await sql`insert into document_comments (id, version_id, author_email, body, quote) values (${nothing}, ${versionId}, 'x@example.com', 'c', 'also gone')`;
	const before = await sql`select id, anchor_heading from document_comments where version_id = ${versionId}`;
	assert.ok(before.every((row) => row.anchor_heading === ''), 'rows from before start empty');

	const threads = await docThreads(versionId);
	const byId = Object.fromEntries(threads.map((item) => [item.id, item]));
	assert.equal(byId[inBody].anchorHeading, 'Uniform', 'from where the quote sits');
	assert.equal(byId[gone].anchorHeading, 'Dress Code', 'from the section it was made on');
	assert.equal(byId[gone].anchored, false);
	assert.equal(byId[gone].quote, 'words long since edited away', 'the original quote is kept');
	assert.equal(byId[nothing].anchorHeading, '', 'nothing to go on: stays empty');
	const stored = Object.fromEntries((await sql`select id, anchor_heading from document_comments where version_id = ${versionId}`).map((row) => [String(row.id), row.anchor_heading]));
	assert.deepEqual([stored[inBody], stored[gone], stored[nothing]], ['Uniform', 'Dress Code', ''], 'written back');

	// Once stored, it stays, even when the passage is edited away and its heading renamed.
	assert.ok((await saveDocDraft({ versionId, body: '# Clothing\n\nKhaki pants.', by: 'test' })).ok);
	const after = (await docThreads(versionId)).find((item) => item.id === inBody);
	assert.equal(after.anchored, false);
	assert.equal(after.anchorHeading, 'Uniform');
	assert.equal(after.quote, 'Navy pants');
});

dbtest('authors edit their own comments and replies; nobody else can', async (t) => {
	const { sql, versionId } = await draft(t);
	const { addDocComment, editDocComment, docThreads } = await school();
	const thread = await addDocComment({ versionId, body: 'First thought', quote: 'Navy pants', author: ME });
	const reply = await addDocComment({ versionId, parentId: thread.id, body: 'Agreed', author: OTHER });
	assert.ok(thread.ok && reply.ok);

	const edited = await editDocComment({ id: thread.id, versionId, body: '  Second thought  ', by: 'staff@example.com' });
	assert.deepEqual(edited, { ok: true, threadId: thread.id }, 'the author (email case aside) edits it');
	const [row] = await sql`select body, edited_at from document_comments where id = ${thread.id}`;
	assert.equal(row.body, 'Second thought');
	assert.ok(row.edited_at instanceof Date, 'edited_at is set');
	const view = (await docThreads(versionId))[0];
	assert.equal(view.body, 'Second thought');
	assert.ok(view.editedAt, 'the thread says it was edited');
	assert.equal(view.replies[0].editedAt, '', 'the reply was not');

	const before = String(row.edited_at.toISOString());
	assert.ok((await editDocComment({ id: thread.id, versionId, body: 'Second thought', by: ME.email })).ok);
	const [same] = await sql`select edited_at from document_comments where id = ${thread.id}`;
	assert.equal(same.edited_at.toISOString(), before, 'saving the same text changes nothing');

	const theirs = await editDocComment({ id: reply.id, versionId, body: 'Hijacked', by: ME.email });
	assert.equal(theirs.ok, false, 'not someone else’s');
	const adminEdit = await editDocComment({ id: thread.id, versionId, body: 'Admin rewrite', by: OTHER.email });
	assert.equal(adminEdit.ok, false, 'not even an admin edits another person’s words');
	assert.equal((await editDocComment({ id: thread.id, versionId, body: 'x', by: '' })).ok, false, 'no one signed in, no edit');
	assert.equal((await editDocComment({ id: reply.id, versionId, body: 'Agreed, strongly', by: OTHER.email })).ok, true, 'a reply’s author edits it');
	const empty = await editDocComment({ id: thread.id, versionId, body: '   ', by: ME.email });
	assert.equal(empty.ok, false); assert.equal(empty.fields?.body, 'Required');
	assert.ok((await editDocComment({ id: thread.id, versionId, body: 'y'.repeat(6000), by: ME.email })).ok);
	assert.equal((await sql`select length(body) as n from document_comments where id = ${thread.id}`)[0].n, 5000, 'clipped like a new comment');
	const [still] = await sql`select body from document_comments where id = ${reply.id}`;
	assert.equal(still.body, 'Agreed, strongly');
	assert.equal((await editDocComment({ id: randomUUID(), versionId, body: 'x', by: ME.email })).ok, false, 'a missing comment');
});

dbtest('deleting a reply removes only it; deleting a thread removes its replies', async (t) => {
	const { sql, versionId } = await draft(t);
	const { addDocComment, deleteDocComment, docThreads } = await school();
	const thread = await addDocComment({ versionId, body: 'Thread', quote: 'Navy pants', author: ME });
	const mine = await addDocComment({ versionId, parentId: thread.id, body: 'My reply', author: ME });
	const theirs = await addDocComment({ versionId, parentId: thread.id, body: 'Their reply', author: OTHER });
	assert.ok(thread.ok && mine.ok && theirs.ok);

	assert.equal((await deleteDocComment({ id: theirs.id, versionId, by: ME.email, admin: false })).ok, false, 'staff can’t delete someone else’s reply');
	assert.deepEqual(await deleteDocComment({ id: mine.id, versionId, by: ME.email, admin: false }), { ok: true, threadId: thread.id });
	let threads = await docThreads(versionId);
	assert.equal(threads.length, 1, 'the thread stays');
	assert.deepEqual(threads[0].replies.map((item) => item.body), ['Their reply'], 'only that reply went');

	const other = await addDocComment({ versionId, body: 'Someone else’s thread', quote: 'Doors open at', author: OTHER });
	assert.equal((await deleteDocComment({ id: other.id, versionId, by: ME.email, admin: false })).ok, false, 'not someone else’s thread');
	assert.deepEqual(await deleteDocComment({ id: thread.id, versionId, by: ME.email, admin: false }), { ok: true, threadId: '' });
	const left = await sql`select id from document_comments where version_id = ${versionId}`;
	assert.deepEqual(left.map((row) => String(row.id)), [other.id], 'the thread and every reply on it are gone');

	assert.ok((await deleteDocComment({ id: other.id, versionId, by: 'admin2@example.com', admin: true })).ok, 'an admin may delete any comment');
	threads = await docThreads(versionId);
	assert.equal(threads.length, 0);
});

dbtest('edit and delete respect comment locks and stay on their own version', async (t) => {
	const { sql, versionId, documentId } = await draft(t);
	const { addDocComment, editDocComment, deleteDocComment, publishDocVersion, startDocDraft } = await school();
	const thread = await addDocComment({ versionId, body: 'Before publishing', quote: 'Navy pants', author: ME });
	assert.ok(thread.ok);
	const next = await startDocDraft(documentId, 'a');
	assert.equal(next.ok, false, 'one draft at a time');
	assert.equal((await editDocComment({ id: thread.id, versionId: randomUUID(), body: 'x', by: ME.email })).ok, false, 'a comment is only changed on its own version');
	assert.ok((await publishDocVersion(versionId, 'a')).ok);
	const edit = await editDocComment({ id: thread.id, versionId, body: 'After', by: ME.email });
	assert.equal(edit.ok, false); assert.match(edit.error, /read-only/);
	const gone = await deleteDocComment({ id: thread.id, versionId, by: ME.email, admin: true });
	assert.equal(gone.ok, false); assert.match(gone.error, /read-only/);
	assert.equal((await sql`select body from document_comments where id = ${thread.id}`)[0].body, 'Before publishing');
});

test('the review page wires edit and delete through the CSRF-checked actions, drafts only', () => {
	const page = read('portal/src/lib/pages/doc-review.ts');
	for (const action of ['edit-comment', 'delete-comment']) {
		const handler = page.slice(page.indexOf(`'${action}'`), page.indexOf('},', page.indexOf(`'${action}'`)));
		assert.match(handler, /draftOnly\(form\)/, `${action} refuses published and archived versions`);
		assert.match(handler, /by: email/, `${action} acts as the signed-in person`);
	}
	assert.match(page, /runActions\(Astro,/, 'every action goes through runActions (CSRF checked first)');
	const rail = read('portal/src/components/pages/docs/CommentRail.astro');
	assert.doesNotMatch(rail, /thread\.anchored \? thread\.quote/, 'a lost passage keeps its quote');
	assert.match(rail, /In: \{thread\.anchorHeading\}/);
	assert.match(rail, /data-sd-cmenu/);
	assert.match(rail, /\(edited\)/);
	const css = read('portal/public/css/portal.css');
	for (const selector of ['\n.sd-card{', '\n.sd-c-b{', '\n.sd-q{']) {
		const rule = css.slice(css.indexOf(selector), css.indexOf('}', css.indexOf(selector)));
		assert.match(rule, /overflow-wrap:anywhere/, `${selector} wraps long URLs`);
		assert.match(rule, /min-width:0/, `${selector} can shrink`);
	}
});

import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// Edit / Delete on staff notes (family page and Families sheet). Admins change any
// note, other staff only their own; only kind 'note' rows; inquiry notes keep the
// production-only write guard. None of it emails anyone.

after(async () => { if (process.env.DATABASE_URL) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });

const AUTHOR = { email: 'Teacher@Example.com', roles: ['staff'] };
const OTHER = { email: 'someone-else@example.com', roles: ['staff'] };
const ADMIN = { email: 'office@example.com', roles: ['admin'] };
const LOCAL = () => ({ DEV_LOCAL: '1', DATABASE_URL: process.env.DATABASE_URL });
const PREVIEW = { CONTEXT: 'deploy-preview' };

const emailCount = async (sql) => (await sql`select count(*)::int as n from email_log`)[0].n;

test('mayChangeNote: admins any note, others only their own (case-insensitive), never a blank author', async () => {
	const { mayChangeNote } = await import('../packages/school/src/note-access.ts');
	assert.equal(mayChangeNote('teacher@example.com', AUTHOR), true);
	assert.equal(mayChangeNote(' TEACHER@example.COM ', AUTHOR), true);
	assert.equal(mayChangeNote('teacher@example.com', OTHER), false);
	assert.equal(mayChangeNote('Staff note', ADMIN), true);
	assert.equal(mayChangeNote('', { email: '', roles: ['staff'] }), false);
	assert.equal(mayChangeNote('teacher@example.com', { email: 'teacher@example.com', roles: [] }), true);
});

test('family notes: author edits and deletes own, admin any, others nothing; non-notes and empty text refused; no email', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, dbReady, addFamilyNote, logFamilyActivity, listFamilyActivity, editFamilyNote, deleteFamilyNote } = await import('@tca/school');
	await dbReady();
	const sql = db();
	const family = randomUUID(), elsewhere = randomUUID();
	for (const id of [family, elsewhere]) await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${'Notes'}, ${`notes-${id}@example.com`}, ${''}, ${''}, ${['prospect']})`;
	try {
		const emailsBefore = await emailCount(sql);
		await addFamilyNote(family, 'teacher@example.com', 'Called about K');
		await addFamilyNote(family, 'other@example.com', 'Wrong family, oops');
		await logFamilyActivity(family, 'merged', 'teacher@example.com', 'Families combined');
		const rows = await listFamilyActivity(family);
		const mine = rows.find((row) => row.note === 'Called about K');
		const theirs = rows.find((row) => row.note === 'Wrong family, oops');
		const merged = rows.find((row) => row.kind === 'merged');
		assert.equal(mine.editedAt, null);

		// Author edits own note: text changes, at/by stay, edited_at is set.
		assert.deepEqual(await editFamilyNote({ id: mine.id, familyId: family, note: '  Called about K and 1st  ', actor: AUTHOR }), { ok: true });
		const edited = (await listFamilyActivity(family)).find((row) => row.id === mine.id);
		assert.equal(edited.note, 'Called about K and 1st');
		assert.equal(edited.at, mine.at);
		assert.equal(edited.by, mine.by);
		assert.ok(edited.editedAt);

		// Empty text is refused like add.
		assert.equal((await editFamilyNote({ id: mine.id, familyId: family, note: '   ', actor: AUTHOR })).ok, false);
		assert.equal((await listFamilyActivity(family)).find((row) => row.id === mine.id).note, 'Called about K and 1st');

		// Non-admin cannot touch someone else's note.
		const denied = await editFamilyNote({ id: theirs.id, familyId: family, note: 'Hijacked', actor: AUTHOR });
		assert.equal(denied.ok, false);
		assert.match(denied.error, /Only the person who wrote this note or an admin/);
		assert.equal((await deleteFamilyNote({ id: theirs.id, familyId: family, actor: AUTHOR })).ok, false);
		assert.equal((await listFamilyActivity(family)).find((row) => row.id === theirs.id).note, 'Wrong family, oops');

		// Non-note rows are never editable or deletable, even by an admin or their "author".
		assert.equal((await editFamilyNote({ id: merged.id, familyId: family, note: 'x', actor: ADMIN })).ok, false);
		assert.equal((await deleteFamilyNote({ id: merged.id, familyId: family, actor: ADMIN })).ok, false);
		assert.equal((await deleteFamilyNote({ id: merged.id, familyId: family, actor: AUTHOR })).ok, false);
		assert.ok((await listFamilyActivity(family)).some((row) => row.id === merged.id && row.note === 'Families combined'));

		// A note is only reachable through its own family.
		assert.equal((await deleteFamilyNote({ id: mine.id, familyId: elsewhere, actor: ADMIN })).ok, false);
		assert.equal((await editFamilyNote({ id: 'not-a-uuid', familyId: family, note: 'x', actor: ADMIN })).ok, false);

		// Admin edits and deletes another author's note.
		assert.deepEqual(await editFamilyNote({ id: theirs.id, familyId: family, note: 'Fixed by office', actor: ADMIN }), { ok: true });
		const fixed = (await listFamilyActivity(family)).find((row) => row.id === theirs.id);
		assert.equal(fixed.by, 'other@example.com');
		assert.equal(fixed.at, theirs.at);
		assert.deepEqual(await deleteFamilyNote({ id: theirs.id, familyId: family, actor: ADMIN }), { ok: true });

		// Author deletes own note: the row is gone.
		assert.deepEqual(await deleteFamilyNote({ id: mine.id, familyId: family, actor: AUTHOR }), { ok: true });
		const left = await listFamilyActivity(family);
		assert.deepEqual(left.map((row) => row.kind), ['merged']);
		assert.equal((await deleteFamilyNote({ id: mine.id, familyId: family, actor: AUTHOR })).ok, false);

		assert.equal(await emailCount(sql), emailsBefore);
	} finally {
		for (const id of [family, elsewhere]) await sql`delete from families where id = ${id}`;
	}
});

test('inquiry notes: same rules, behind the production-only write guard; no email', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, dbReady, incomingActivity, editIncomingNote, deleteIncomingNote } = await import('@tca/school');
	const { addIncomingNote, markContacted } = await import('../packages/school/src/incoming/repository.ts');
	await dbReady();
	const sql = db();
	const inquiry = randomUUID(), other = randomUUID();
	for (const id of [inquiry, other]) await sql`insert into inquiries (id, email, source, details) values (${id}, ${`inq-${id}@example.com`}, 'contact', ${sql.json({})})`;
	try {
		const emailsBefore = await emailCount(sql);
		const env = LOCAL();
		assert.deepEqual(await addIncomingNote(inquiry, 'teacher@example.com', 'Left a voicemail', { env }), { ok: true });
		assert.deepEqual(await addIncomingNote(inquiry, 'other@example.com', 'Wrong family', { env }), { ok: true });
		assert.deepEqual(await markContacted(inquiry, 'teacher@example.com', 'contacted', { env }), { ok: true });
		const rows = await incomingActivity(inquiry);
		const mine = rows.find((row) => row.note === 'Left a voicemail');
		const theirs = rows.find((row) => row.note === 'Wrong family');
		const contacted = rows.find((row) => row.kind === 'contacted');

		// Outside production / local dev: refused before anything changes.
		assert.deepEqual(await editIncomingNote({ id: mine.id, inquiryId: inquiry, note: 'x', actor: ADMIN }, { env: PREVIEW }), { skipped: 'not-production' });
		assert.deepEqual(await deleteIncomingNote({ id: mine.id, inquiryId: inquiry, actor: ADMIN }, { env: PREVIEW }), { skipped: 'not-production' });
		assert.equal((await incomingActivity(inquiry)).length, 3);

		// Author edits own; at/by stay; edited_at set. Empty is refused.
		assert.deepEqual(await editIncomingNote({ id: mine.id, inquiryId: inquiry, note: 'Left a voicemail, will call Friday', actor: AUTHOR }, { env }), { ok: true });
		const edited = (await incomingActivity(inquiry)).find((row) => row.id === mine.id);
		assert.equal(edited.note, 'Left a voicemail, will call Friday');
		assert.equal(edited.at, mine.at);
		assert.equal(edited.by, mine.by);
		assert.ok(edited.editedAt);
		assert.deepEqual(await editIncomingNote({ id: mine.id, inquiryId: inquiry, note: ' ', actor: AUTHOR }, { env }), { error: 'Add a note.' });

		// Non-admin cannot touch another's note; nobody touches contact history.
		assert.ok('error' in await editIncomingNote({ id: theirs.id, inquiryId: inquiry, note: 'Hijacked', actor: AUTHOR }, { env }));
		assert.ok('error' in await deleteIncomingNote({ id: theirs.id, inquiryId: inquiry, actor: AUTHOR }, { env }));
		assert.ok('error' in await editIncomingNote({ id: contacted.id, inquiryId: inquiry, note: 'x', actor: ADMIN }, { env }));
		assert.ok('error' in await deleteIncomingNote({ id: contacted.id, inquiryId: inquiry, actor: ADMIN }, { env }));
		assert.ok('error' in await deleteIncomingNote({ id: mine.id, inquiryId: other, actor: ADMIN }, { env }));
		assert.equal((await incomingActivity(inquiry)).find((row) => row.id === theirs.id).note, 'Wrong family');

		// Admin changes anyone's note; author deletes own.
		assert.deepEqual(await editIncomingNote({ id: theirs.id, inquiryId: inquiry, note: 'Fixed', actor: ADMIN }, { env }), { ok: true });
		assert.deepEqual(await deleteIncomingNote({ id: theirs.id, inquiryId: inquiry, actor: ADMIN }, { env }), { ok: true });
		assert.deepEqual(await deleteIncomingNote({ id: mine.id, inquiryId: inquiry, actor: AUTHOR }, { env }), { ok: true });
		assert.deepEqual((await incomingActivity(inquiry)).map((row) => row.kind), ['contacted']);

		assert.equal(await emailCount(sql), emailsBefore);
	} finally {
		for (const id of [inquiry, other]) await sql`delete from inquiries where id = ${id}`;
	}
});

test('page actions: CSRF required, server re-checks the author, family page pins its own family', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { runActions } = await import('../portal/src/lib/actions.ts');
	const { noteChangeActions, familyFeed } = await import('../portal/src/lib/pages/families.ts');
	const { db, dbReady, addFamilyNote, listFamilyActivity, logFamilyActivity } = await import('@tca/school');
	await dbReady();
	const sql = db();
	const family = randomUUID(), elsewhere = randomUUID();
	for (const id of [family, elsewhere]) await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${'Notes'}, ${`notes-${id}@example.com`}, ${''}, ${''}, ${['prospect']})`;
	const post = (values, csrf = 'token') => {
		const form = new FormData();
		for (const [key, value] of Object.entries({ csrf, ...values })) form.set(key, value);
		return { request: { method: 'POST', formData: async () => form }, cookies: { get: () => ({ value: 'token' }) } };
	};
	try {
		await addFamilyNote(family, 'other@example.com', 'Their note');
		await addFamilyNote(family, 'teacher@example.com', 'My note');
		await logFamilyActivity(family, 'request', '', 'Asked to join');
		const rows = await listFamilyActivity(family);
		const their = rows.find((row) => row.note === 'Their note'), my = rows.find((row) => row.note === 'My note');

		// The feed carries id/kind/source and shows controls only where the viewer may act.
		const feed = await familyFeed({ account: { id: family }, inquiries: [] }, AUTHOR);
		assert.deepEqual(feed.map((item) => [item.note, item.source, item.parent === family, item.canChange]).sort(), [
			['Asked to join', 'family', true, false], ['My note', 'family', true, true], ['Their note', 'family', true, false],
		]);
		assert.ok((await familyFeed({ account: { id: family }, inquiries: [] }, ADMIN)).filter((item) => item.kind === 'note').every((item) => item.canChange));

		const sheet = noteChangeActions(AUTHOR, () => '/admin/families?family=x');
		// Bad CSRF never dispatches.
		assert.equal((await runActions(post({ action: 'note-delete', id: my.id, source: 'family', parent: family }, 'stale'), sheet)).error, 'That request expired. Try again.');
		// A forged post for someone else's note is refused server-side.
		assert.match((await runActions(post({ action: 'note-delete', id: their.id, source: 'family', parent: family }), sheet)).error, /Only the person/);
		assert.match((await runActions(post({ action: 'note-edit', id: their.id, source: 'family', parent: family, note: 'x' }), sheet)).error, /Only the person/);
		// Own note: edit then delete, back to the same sheet.
		assert.deepEqual(await runActions(post({ action: 'note-edit', id: my.id, source: 'family', parent: family, note: 'My note, fixed' }), sheet), { redirect: '/admin/families?family=x' });
		assert.equal((await listFamilyActivity(family)).find((row) => row.id === my.id).note, 'My note, fixed');

		// Family page: a posted `parent` for another family is ignored.
		const page = noteChangeActions(ADMIN, () => `/admin/families/${elsewhere}`, elsewhere);
		assert.match((await runActions(post({ action: 'note-delete', id: my.id, source: 'family', parent: family }), page)).error, /gone/);
		assert.deepEqual(await runActions(post({ action: 'note-delete', id: my.id, source: 'family', parent: family }), noteChangeActions(ADMIN, () => '/x', family)), { redirect: '/x' });
		assert.equal((await listFamilyActivity(family)).some((row) => row.id === my.id), false);
	} finally {
		for (const id of [family, elsewhere]) await sql`delete from families where id = ${id}`;
	}
});

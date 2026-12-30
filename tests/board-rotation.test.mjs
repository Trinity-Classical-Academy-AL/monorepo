import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// Board on-call rotation: weeks start Monday 00:00 America/Chicago, a one-week override wins,
// and each interview request makes exactly one outbox email from every entry point (here: logged or
// skipped, never sent: this process has no Resend key and is not production; see board-email.test.mjs).

after(async () => { if (process.env.DATABASE_URL) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });

test('weekStartOf: Monday 00:00 in Chicago, not UTC', async () => {
	const { weekStartOf } = await import('../packages/school/src/board.ts');
	assert.equal(weekStartOf(new Date('2026-12-08T15:00:00Z')), '2026-12-07'); // Tuesday
	assert.equal(weekStartOf(new Date('2026-12-07T06:00:00Z')), '2026-12-07'); // Monday 00:00 CST
	assert.equal(weekStartOf(new Date('2026-12-07T05:59:00Z')), '2026-11-30'); // still Sunday night in Chicago
	assert.equal(weekStartOf(new Date('2026-12-13T23:00:00Z')), '2026-12-07'); // Sunday
});

test('onCallFor: rolls weekly from the anchor, wraps, and a one-week override wins', async () => {
	const { onCallFor } = await import('../packages/school/src/board.ts');
	const members = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
	const rotation = { order: ['a', 'b', 'c'], anchor: '2026-12-07' };
	const none = new Map();
	assert.equal(onCallFor('2026-12-07', rotation, members, none).member.id, 'a');
	assert.equal(onCallFor('2026-12-14', rotation, members, none).member.id, 'b');
	assert.equal(onCallFor('2026-12-28', rotation, members, none).member.id, 'a');
	assert.equal(onCallFor('2026-11-30', rotation, members, none).member.id, 'c');
	const swapped = onCallFor('2026-12-14', rotation, members, new Map([['2026-12-14', 'c']]));
	assert.deepEqual([swapped.member.id, swapped.override], ['c', true]);
	// Someone removed from the board drops out of the order; an empty rotation has no one.
	assert.equal(onCallFor('2026-12-14', rotation, [{ id: 'a' }, { id: 'c' }], none).member.id, 'c');
	assert.equal(onCallFor('2026-12-07', { order: [], anchor: '' }, members, none).member, null);
});

test('contactedNote names the person and the Chicago date', async () => {
	const { contactedNote } = await import('../packages/school/src/board.ts');
	assert.equal(contactedNote('Morgan Ellis', new Date('2026-12-08T15:00:00Z')), 'Contacted by Morgan Ellis on Dec 8, 2026');
});

test('interview requests: one outbox email per request from both entry points, nothing sent here; old and prior-year skipped', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	process.env.INQUIRY_AUTOREPLY = 'off';
	delete process.env.RESEND_API_KEY;
	const { db, dbReady, createInquiry, notifyOnCallOfInterview } = await import('@tca/school');
	const { upsertIncoming } = await import('../packages/school/src/incoming/repository.ts');
	await dbReady();
	const sql = db();
	const stamp = randomUUID().slice(0, 8), ids = [];
	const emailsBefore = (await sql`select count(*)::int as n from email_log`)[0].n;
	try {
		// Portal /interview form path.
		const portal = await createInquiry({ email: `board-test-${stamp}@example.com`, name: 'Test Family', phone: '555-0100', grades: ['K'], message: '', source: 'interview', notify: false });
		assert.ok(portal.ok); ids.push(portal.id);
		// Formaloo ingest path (upsertIncoming), twice: a webhook retry or the catch-up sync.
		const row = { externalSource: 'formaloo', externalId: `board-test-${stamp}`, createdAt: new Date().toISOString(), name: 'Formaloo Family', email: `board-test-f-${stamp}@example.com`,
			phone: '', message: '', source: 'formaloo_interview', contactType: 'interview', details: { enrollmentYear: '2027-28' }, status: 'new', priorYear: false, alreadyFamily: false, contactedAt: null, contactedBy: null };
		const env = { DEV_LOCAL: '1', DATABASE_URL: process.env.DATABASE_URL };
		const first = await upsertIncoming(row, { env }); ids.push(first.id);
		const again = await upsertIncoming(row, { env });
		assert.deepEqual([first.inserted, again.inserted, again.id], [true, false, first.id]);
		const prior = await upsertIncoming({ ...row, externalId: `board-test-old-${stamp}`, priorYear: true }, { env }); ids.push(prior.id);
		const outbox = await sql`select related_id, kind, status, body_text from board_outbox where related_id in ${sql(ids)}`;
		assert.equal(outbox.filter((item) => item.related_id === portal.id).length, 1);
		assert.equal(outbox.filter((item) => item.related_id === first.id).length, 1);
		assert.equal(outbox.filter((item) => item.related_id === prior.id).length, 0);
		assert.ok(outbox.every((item) => item.kind === 'oncall-interview' && ['logged', 'skipped'].includes(item.status)));
		assert.match(outbox[0].body_text, /call them today, then click Contacted/);
		assert.deepEqual(await notifyOnCallOfInterview(first.id), { saved: false, reason: 'duplicate' });
		assert.equal((await sql`select count(*)::int as n from email_log`)[0].n, emailsBefore, 'no email path was used');
	} finally {
		await sql`delete from board_outbox where related_id in ${sql(ids.filter(Boolean))}`;
		await sql`delete from applications where inquiry_id in ${sql(ids.filter(Boolean))}`;
		await sql`delete from inquiries where id in ${sql(ids.filter(Boolean))}`;
	}
});

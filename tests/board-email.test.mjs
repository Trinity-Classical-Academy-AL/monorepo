import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// Board emails go out for real now. These pin the rules: one send per outbox row (claimed first),
// board members only (never a family), failures recorded and never thrown into ingest, local and
// preview sites log only, the daily summary once per Central date at 7 AM (CST and CDT), and the
// dev seed scripts refuse any database that is not on this machine.
// The transport is mocked: global fetch stands in for Resend, so the real sendEmail path runs.

after(async () => { if (process.env.DATABASE_URL) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });

const PROD = { RESEND_API_KEY: 're_test_not_a_key', INCOMING_PRODUCTION: 'yes' };

test('boardSendBlocked: kill switch, local, no key and preview sites never send; production does', async () => {
	const { boardSendBlocked } = await import('../packages/school/src/board.ts');
	assert.equal(boardSendBlocked(PROD), '');
	assert.equal(boardSendBlocked({ RESEND_API_KEY: 'k', CONTEXT: 'production' }), '');
	for (const off of ['off', 'OFF', ' off ', 'false', '0', 'no']) assert.equal(boardSendBlocked({ ...PROD, BOARD_EMAILS: off }), 'BOARD_EMAILS=off', off);
	assert.equal(boardSendBlocked({ ...PROD, BOARD_EMAILS: 'on' }), '');
	assert.equal(boardSendBlocked({ ...PROD, DEV_LOCAL: '1' }), 'local');
	assert.equal(boardSendBlocked({ ...PROD, DEV_LOCAL: '1', DATABASE_URL: 'postgres://tca:tca@127.0.0.1:5432/tca' }), 'local');
	assert.equal(boardSendBlocked({ INCOMING_PRODUCTION: 'yes' }), 'no RESEND_API_KEY');
	assert.equal(boardSendBlocked({ RESEND_API_KEY: 'k', CONTEXT: 'deploy-preview' }), 'not production');
	assert.equal(boardSendBlocked({ RESEND_API_KEY: 'k' }), 'not production');
});

test('daily summary is due only in the 7 AM Chicago hour: 13:00 UTC in CST, 12:00 UTC in CDT', async () => {
	const { boardSummaryDue, chicagoHour } = await import('../packages/school/src/board.ts');
	// CST (UTC-6): January.
	assert.equal(boardSummaryDue(new Date('2027-01-15T12:00:00Z')), false); // 6:00 AM
	assert.equal(boardSummaryDue(new Date('2027-01-15T13:00:00Z')), true); // 7:00 AM
	assert.equal(boardSummaryDue(new Date('2027-01-15T13:02:30Z')), true); // a late cron tick
	// CDT (UTC-5): July.
	assert.equal(boardSummaryDue(new Date('2027-07-15T12:00:00Z')), true); // 7:00 AM
	assert.equal(boardSummaryDue(new Date('2027-07-15T13:00:00Z')), false); // 8:00 AM
	// Transition days: spring forward Mar 14 2027, fall back Nov 7 2027 (both before 7 AM).
	assert.deepEqual([12, 13].map((h) => boardSummaryDue(new Date(`2027-03-14T${h}:00:00Z`))), [true, false]);
	assert.deepEqual([12, 13].map((h) => boardSummaryDue(new Date(`2027-11-07T${h}:00:00Z`))), [false, true]);
	assert.equal(chicagoHour(new Date('2026-12-08T06:00:00Z')), 0); // midnight is 0, not 24
	// The function is scheduled at exactly those two UTC hours, every day.
	const fn = readFileSync('portal/netlify/functions/board-daily-summary.ts', 'utf8');
	assert.match(fn, /schedule: '0 12,13 \* \* \*'/);
	assert.match(fn, /boardSummaryDue\(\)/);
});

test('dev board scripts refuse a non-loopback DATABASE_URL and are never imported by app code', () => {
	for (const script of ['scripts/dev/seed-board.mjs', 'scripts/dev/simulate-interview.mjs']) {
		for (const env of [
			{ DEV_LOCAL: '1', DATABASE_URL: 'postgres://tca:tca@db.example.com:5432/tca' },
			{ DEV_LOCAL: '1', DATABASE_URL: 'postgres://tca:tca@ep-cool-name.us-east-2.aws.neon.tech/tca?sslmode=require' },
			{ DEV_LOCAL: '1', DATABASE_URL: 'postgres://tca:tca@127.0.0.1:1/tca', NETLIFY: 'true' },
			{ DATABASE_URL: 'postgres://tca:tca@127.0.0.1:1/tca' },
		]) {
			const run = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30000 });
			assert.notEqual(run.status, 0, `${script} must refuse ${env.DATABASE_URL}`);
			assert.match(run.stderr, /Local dev refused/, script);
		}
	}
	const seen = [];
	const walk = (dir) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue; if (statSync(path).isDirectory()) walk(path); else if (/\.(ts|tsx|mjs|js|astro)$/.test(name)) seen.push(path); } };
	for (const root of ['packages', 'portal/src', 'portal/netlify', 'src', 'netlify/functions']) walk(root);
	for (const path of seen) assert.doesNotMatch(readFileSync(path, 'utf8'), /scripts\/dev\/(seed-board|simulate-interview)/, path);
	assert.ok(seen.length > 50);
});

test('board emails: sent once to the on-call member, never to a family; failures recorded; local logs only; daily summary once per day', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	// It rewrites the live rotation while it runs: never against a database off this machine.
	if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) return t.skip('DATABASE_URL is not a loopback database');
	const saved = { ...process.env };
	for (const key of ['DEV_LOCAL', 'NETLIFY', 'CONTEXT', 'DEPLOY_URL', 'BOARD_EMAILS']) delete process.env[key];
	// No Resend pacing here: a paced send that outlives the 50 ms hang timeout would land in a later subtest.
	Object.assign(process.env, PROD, { INQUIRY_AUTOREPLY: 'off', PORTAL_ORIGIN: 'https://portal.test.example', RESEND_MIN_INTERVAL_MS: '0' });
	const links = (text) => text.match(/https?:\/\/\S+/g) ?? [];
	const realFetch = globalThis.fetch;
	let calls = [], mode = 'ok';
	globalThis.fetch = async (url, init) => {
		if (!String(url).startsWith('https://api.resend.com/')) throw new Error(`unexpected fetch ${url}`);
		const body = JSON.parse(init.body);
		calls.push(body);
		if (mode === 'throw') throw new Error('network down');
		if (mode === 'hang') return new Promise(() => {});
		if (mode === 'reject') return new Response('bad', { status: 422 });
		return new Response(JSON.stringify({ id: `re_${calls.length}` }));
	};
	const school = await import('@tca/school');
	const { db, dbReady, createInquiry, notifyOnCallOfInterview, deliverOutbox, sweepBoardOutbox, saveRotationOrder, runBoardDailySummary, previewBoardDailySummary, addBoardMember } = school;
	const { upsertIncoming } = await import('../packages/school/src/incoming/repository.ts');
	await dbReady();
	const sql = db();
	const stamp = randomUUID().slice(0, 8);
	const [rotationBefore] = await sql`select value from settings where key = 'board_rotation'`;
	const boardEmails = [`board-a-${stamp}@example.com`, `board-b-${stamp}@example.com`];
	const inviteEmail = `board-new-${stamp}@example.com`;
	const memberIds = [randomUUID(), randomUUID()];
	const inquiryIds = [], keys = [];
	const recipients = () => calls.flatMap((call) => call.to);
	const outbox = async (where) => (await sql`select * from board_outbox where related_id = ${where}`)[0];
	try {
		await sql`insert into board_members (id, email, name) values (${memberIds[0]}, ${boardEmails[0]}, 'Avery Board'), (${memberIds[1]}, ${boardEmails[1]}, 'Blake Board')`;
		await saveRotationOrder(memberIds);
		const interview = async (label) => {
			const made = await createInquiry({ email: `family-${label}-${stamp}@example.com`, name: `Family ${label}`, phone: '555-0100', grades: ['K'], message: '', source: 'interview', notify: false });
			assert.ok(made.ok); inquiryIds.push(made.id); return made.id;
		};

		await t.test('portal interview request: one email to the current on-call member, logged as sent', async () => {
			calls = [];
			const id = await interview('portal');
			assert.deepEqual(recipients(), [boardEmails[0]]);
			assert.match(calls[0].subject, /Call today: Family portal requested an interview/);
			assert.ok(calls[0].text.includes(`https://portal.test.example/admin/families?family=${id}`));
			assert.ok(links(calls[0].text).every((link) => link.startsWith('https://portal.test.example/')), 'every link uses PORTAL_ORIGIN');
			const row = await outbox(id);
			assert.deepEqual([row.status, row.provider_id, row.error, row.to_email], ['sent', 're_1', '', boardEmails[0]]);
			assert.ok(row.sent_at);
			// Same request again (double submit, retry): nothing more.
			assert.deepEqual(await notifyOnCallOfInterview(id, { env: PROD }), { saved: false, reason: 'duplicate' });
			assert.equal(await deliverOutbox(row.id), 'already-claimed');
			assert.equal(calls.length, 1);
		});

		await t.test('Formaloo webhook then catch-up sync of the same row: one email', async () => {
			calls = [];
			const row = { externalSource: 'formaloo', externalId: `board-email-${stamp}`, createdAt: new Date().toISOString(), name: 'Formaloo Family', email: `formaloo-${stamp}@example.com`,
				phone: '', message: '', source: 'formaloo_interview', contactType: 'interview', details: { enrollmentYear: '2027-28' }, status: 'new', priorYear: false, alreadyFamily: false, contactedAt: null, contactedBy: null };
			const env = { INCOMING_PRODUCTION: 'yes' };
			const first = await upsertIncoming(row, { env }); inquiryIds.push(first.id);
			const again = await upsertIncoming(row, { env });
			const third = await upsertIncoming(row, { env });
			assert.deepEqual([first.inserted, again.inserted, third.inserted], [true, false, false]);
			assert.deepEqual(recipients(), [boardEmails[0]]);
			assert.equal((await outbox(first.id)).status, 'sent');
		});

		await t.test('a queued row raced by three senders goes out once', async () => {
			calls = [];
			const id = randomUUID(), key = `test-race:${stamp}`; keys.push(key);
			await sql`insert into board_outbox (id, kind, dedupe_key, to_email, to_name, subject, body_text, related_id) values (${id}, 'oncall-interview', ${key}, ${boardEmails[1]}, 'Blake', 'Race', 'Body', ${key})`;
			const results = await Promise.all([deliverOutbox(id, { env: PROD }), deliverOutbox(id, { env: PROD }), deliverOutbox(id, { env: PROD })]);
			assert.deepEqual(results.sort(), ['already-claimed', 'already-claimed', 'sent']);
			assert.equal(calls.length, 1);
		});

		await t.test('a rejected or thrown send is recorded as failed and the request is still saved', async () => {
			calls = []; mode = 'reject';
			const rejected = await interview('rejected');
			assert.equal((await outbox(rejected)).status, 'failed');
			assert.equal((await outbox(rejected)).error, 'resend-rejected');
			mode = 'throw';
			const thrown = await interview('thrown');
			const row = await outbox(thrown);
			assert.equal(row.status, 'failed');
			assert.match(row.error, /network down/);
			const formaloo = await upsertIncoming({ externalSource: 'formaloo', externalId: `board-email-fail-${stamp}`, createdAt: new Date().toISOString(), name: 'Fail Family', email: `fail-${stamp}@example.com`,
				phone: '', message: '', source: 'formaloo_interview', contactType: 'interview', details: {}, status: 'new', priorYear: false, alreadyFamily: false, contactedAt: null, contactedBy: null }, { env: { INCOMING_PRODUCTION: 'yes' } });
			inquiryIds.push(formaloo.id);
			assert.equal(formaloo.inserted, true, 'ingest is not broken by a failed send');
			assert.equal((await outbox(formaloo.id)).status, 'failed');
			// A failed row is never retried automatically (it may have reached Resend).
			mode = 'ok'; const before = calls.length;
			assert.equal(await deliverOutbox(row.id, { env: PROD }), 'already-claimed');
			assert.equal(calls.length, before);
			assert.ok(recipients().every((to) => boardEmails.includes(to)));
		});

		await t.test('local mode, no key, kill switch and preview sites log only and never call Resend', async () => {
			calls = [];
			for (const [label, env] of [['local', { ...PROD, DEV_LOCAL: '1', DATABASE_URL: 'postgres://tca:tca@127.0.0.1:5432/tca' }], ['nokey', { INCOMING_PRODUCTION: 'yes' }], ['off', { ...PROD, BOARD_EMAILS: 'off' }], ['preview', { RESEND_API_KEY: 'k', CONTEXT: 'deploy-preview' }]]) {
				const id = randomUUID(), key = `test-local-${label}:${stamp}`; keys.push(key);
				await sql`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id) values (${id}, 'oncall-interview', ${key}, ${boardEmails[0]}, 'Local', 'Body', ${key})`;
				assert.equal(await deliverOutbox(id, { env }), 'logged', label);
			}
			// The ingest path in a local process: logged, not sent.
			process.env.DEV_LOCAL = '1';
			try { const id = await interview('local'); assert.equal((await outbox(id)).status, 'logged'); }
			finally { delete process.env.DEV_LOCAL; }
			assert.equal(calls.length, 0);
		});

		await t.test('the single send function refuses any address that is not one board member', async () => {
			calls = [];
			for (const [label, to] of [['family', `family-portal-${stamp}@example.com`], ['list', `${boardEmails[0]}, family-portal-${stamp}@example.com`], ['named', `Avery <${boardEmails[0]}>`]]) {
				const id = randomUUID(), key = `test-guard-${label}:${stamp}`; keys.push(key);
				await sql`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id) values (${id}, 'oncall-interview', ${key}, ${to}, 'Guard', 'Body', ${key})`;
				assert.equal(await deliverOutbox(id, { env: PROD }), 'skipped', label);
				assert.match((await sql`select error from board_outbox where id = ${id}`)[0].error, /not a board member/);
			}
			assert.equal(calls.length, 0);
		});

		await t.test('a hung send times out as failed; the request is saved and the row is never retried', async () => {
			calls = []; mode = 'hang';
			const id = randomUUID(), key = `test-hang:${stamp}`; keys.push(key);
			await sql`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id) values (${id}, 'oncall-interview', ${key}, ${boardEmails[0]}, 'Hang', 'Body', ${key})`;
			assert.equal(await deliverOutbox(id, { env: PROD, timeoutMs: 50 }), 'failed');
			assert.match((await sql`select error from board_outbox where id = ${id}`)[0].error, /timed out/);
			mode = 'ok';
		});

		await t.test('deliverOutbox never throws, even when recording the result fails', async () => {
			calls = [];
			const id = randomUUID(), key = `test-finish:${stamp}`; keys.push(key);
			await sql`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id) values (${id}, 'oncall-interview', ${key}, ${boardEmails[0]}, 'Finish', 'Body', ${key})`;
			await sql`alter table board_outbox add constraint board_test_no_sent check (status <> 'sent') not valid`;
			try { assert.equal(await deliverOutbox(id, { env: PROD }), 'error'); }
			finally { await sql`alter table board_outbox drop constraint board_test_no_sent`; }
			assert.equal(calls.length, 1);
			assert.equal((await sql`select status from board_outbox where id = ${id}`)[0].status, 'sending', 'left for the sweep to flag, never resent');
		});

		await t.test('the sweep sends queued rows a crash left behind, flags interrupted sends, and never resends', async () => {
			calls = [];
			const ids = { old: randomUUID(), fresh: randomUUID(), stuck: randomUUID(), ancient: randomUUID() };
			for (const [label, id] of Object.entries(ids)) keys.push(`test-sweep-${label}:${stamp}`);
			await sql`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id, created_at) values
				(${ids.old}, 'oncall-interview', ${`test-sweep-old:${stamp}`}, ${boardEmails[0]}, 'Old queued', 'Body', ${`test-sweep-old:${stamp}`}, now() - interval '10 minutes'),
				(${ids.fresh}, 'oncall-interview', ${`test-sweep-fresh:${stamp}`}, ${boardEmails[0]}, 'Fresh queued', 'Body', ${`test-sweep-fresh:${stamp}`}, now()),
				(${ids.ancient}, 'oncall-interview', ${`test-sweep-ancient:${stamp}`}, ${boardEmails[0]}, 'Ancient queued', 'Body', ${`test-sweep-ancient:${stamp}`}, now() - interval '5 days')`;
			await sql`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id, status, claimed_at) values
				(${ids.stuck}, 'oncall-interview', ${`test-sweep-stuck:${stamp}`}, ${boardEmails[0]}, 'Stuck', 'Body', ${`test-sweep-stuck:${stamp}`}, 'sending', now() - interval '20 minutes')`;
			const swept = await sweepBoardOutbox({ env: PROD });
			assert.ok(swept.sent >= 1 && swept.interrupted >= 1 && swept.expired >= 1, JSON.stringify(swept));
			const status = async (id) => (await sql`select status, error from board_outbox where id = ${id}`)[0];
			assert.equal((await status(ids.old)).status, 'sent');
			assert.equal((await status(ids.fresh)).status, 'queued', 'a row still being sent inline is left alone');
			assert.deepEqual([(await status(ids.stuck)).status, (await status(ids.stuck)).error], ['failed', 'interrupted during send; may or may not have been delivered']);
			assert.equal((await status(ids.ancient)).status, 'skipped');
			assert.deepEqual(calls.map((call) => call.subject), ['Old queued']);
			await sweepBoardOutbox({ env: PROD });
			assert.deepEqual(calls.map((call) => call.subject), ['Old queued'], 'a second sweep resends nothing');
		});

		await t.test('nobody on call: recorded as skipped, nothing sent', async () => {
			calls = [];
			await saveRotationOrder([]);
			const id = await interview('empty');
			const row = await outbox(id);
			assert.deepEqual([row.status, row.to_email, row.error], ['skipped', '', 'no one on call']);
			assert.equal(calls.length, 0);
			await saveRotationOrder(memberIds);
		});

		await t.test('daily summary: skipped with nothing new or nobody on call, once per Central date, preview never sends', async () => {
			calls = [];
			// Dates long past, so no other test's rows fall in the 24-hour window.
			const quiet = new Date('2020-01-15T13:00:00Z'), busy = new Date('2020-02-12T13:00:00Z'), empty = new Date('2020-03-11T12:00:00Z');
			keys.push('daily-summary:2020-01-15', 'daily-summary:2020-02-12', 'daily-summary:2020-03-11', 'daily-summary-preview:2020-02-12');
			await sql`delete from board_outbox where dedupe_key in ${sql(keys)}`;
			await saveRotationOrder(memberIds, quiet);
			const nothing = await runBoardDailySummary({ now: quiet, env: PROD });
			assert.equal(nothing.status, 'skipped');
			assert.equal((await sql`select error from board_outbox where id = ${nothing.id}`)[0].error, 'nothing in the last 24 hours');
			assert.equal((await runBoardDailySummary({ now: quiet, env: PROD })).status, 'already-done');
			// One inquiry in the window: sent once to whoever is on call that week.
			const made = await createInquiry({ email: `summary-${stamp}@example.com`, name: 'Summary Family', phone: '', grades: [], message: '', source: 'interested', notify: false });
			inquiryIds.push(made.id);
			await sql`update inquiries set created_at = ${new Date(busy.getTime() - 3600000)} where id = ${made.id}`;
			await saveRotationOrder([memberIds[1], memberIds[0]], busy);
			const preview = await previewBoardDailySummary(busy);
			assert.equal((await sql`select status from board_outbox where id = ${preview.id}`)[0].status, 'preview');
			assert.equal(await deliverOutbox(preview.id, { env: PROD }), 'already-claimed');
			assert.equal(calls.length, 0, 'the preview button never sends');
			const sent = await runBoardDailySummary({ now: busy, env: PROD });
			assert.equal(sent.status, 'sent');
			assert.deepEqual(recipients(), [boardEmails[1]]);
			assert.match(calls[0].text, /Summary Family/);
			assert.ok(links(calls[0].text).every((link) => link.startsWith('https://portal.test.example/')), 'every link uses PORTAL_ORIGIN');
			assert.equal((await runBoardDailySummary({ now: new Date(busy.getTime() + 3600000), env: PROD })).status, 'already-done', 'the second UTC hour sends nothing');
			assert.equal(calls.length, 1);
			// Nobody on call.
			await saveRotationOrder([], empty);
			const nobody = await runBoardDailySummary({ now: empty, env: PROD });
			assert.equal(nobody.status, 'skipped');
			assert.equal((await sql`select error from board_outbox where id = ${nobody.id}`)[0].error, 'no one on call');
			assert.equal(calls.length, 1);
			await saveRotationOrder(memberIds);
		});

		await t.test('adding a board member (Board role, not Admin) sends one invite with the portal sign-in link; only super admins may', async () => {
			calls = [];
			// board_members is who receives families' details: super admins only.
			const refused = await addBoardMember({ name: 'Nope Plain', email: `board-nope-${stamp}@example.com`, by: 'test', superAdmin: false }, { env: PROD });
			assert.equal(refused.ok, false);
			assert.equal((await sql`select count(*)::int as n from board_members where email = ${`board-nope-${stamp}@example.com`}`)[0].n, 0);
			const added = await addBoardMember({ name: 'Casey New', email: inviteEmail, by: 'test', superAdmin: true }, { env: PROD });
			assert.ok(added.ok);
			assert.deepEqual(recipients(), [inviteEmail], 'the board invite is the one email (no access.granted email)');
			assert.equal(calls[0].subject, 'You’re on the TCA portal as a board member');
			assert.ok(calls[0].text.includes('with Board access'));
			assert.deepEqual((await sql`select roles from family_emails where email = ${inviteEmail}`)[0].roles, ['board'], 'Board, never Admin');
			assert.ok(calls[0].text.includes('at https://portal.test.example.'));
			assert.ok(links(calls[0].text).every((link) => link.startsWith('https://portal.test.example')), 'every link uses PORTAL_ORIGIN');
			assert.doesNotMatch(calls[0].text, /127\.0\.0\.1|localhost/);
			const again = await addBoardMember({ name: 'Casey New', email: inviteEmail, by: 'test', superAdmin: true }, { env: PROD });
			assert.ok(again.ok);
			assert.equal(calls.length, 1, 'one invite per address');
			const [row] = await sql`select status from board_outbox where dedupe_key = ${`board-invite:${inviteEmail}`}`;
			assert.equal(row.status, 'sent');
		});
	} finally {
		globalThis.fetch = realFetch;
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		await sql`delete from board_outbox where related_id in ${sql([...inquiryIds, ...keys, ''].filter(Boolean))} or dedupe_key in ${sql([...keys, `board-invite:${inviteEmail}`])}`;
		await sql`delete from applications where inquiry_id in ${sql([...inquiryIds, randomUUID()])}`;
		await sql`delete from inquiries where id in ${sql([...inquiryIds, randomUUID()])}`;
		await sql`delete from board_members where email in ${sql([...boardEmails, inviteEmail])}`;
		// The invite made a portal account with Board: take it away so later tests don't see an extra admin.
		await sql`update family_emails set roles = '{}' where email = ${inviteEmail}`;
		if (rotationBefore) await sql`update settings set value = ${sql.json(rotationBefore.value)} where key = 'board_rotation'`;
		else await sql`delete from settings where key = 'board_rotation'`;
	}
});

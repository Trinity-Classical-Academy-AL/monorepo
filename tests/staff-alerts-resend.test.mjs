import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Never a real send: every test mocks fetch, and the Resend key is fake.
function env(t, values) {
	for (const [key, value] of Object.entries(values)) {
		const old = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old);
	}
}
const live = (t, extra = {}) => env(t, {
	RESEND_API_KEY: 'fake-test-key', DEV_LOCAL: undefined, SCHOOL_NOTIFY_WEBHOOK_URL: undefined,
	RESEND_MIN_INTERVAL_MS: '0', RESEND_RETRY_BASE_MS: '0', RESEND_RETRY_MAX_WAIT_MS: '4000', ...extra,
});
const resendCalls = (calls) => calls.filter((call) => call.url === 'https://api.resend.com/emails');

test('staff alerts go to person-level admins and STAFF_NOTIFY_EMAIL, never a household with only legacy families.roles admin', { skip: !process.env.DATABASE_URL }, async (t) => {
	const stamp = Date.now();
	const office = `office-${stamp}@example.com`;
	live(t, { STAFF_NOTIFY_EMAIL: office });
	const { db, dbReady, notifyStaff } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'error', () => {});
	const legacyFamily = randomUUID(), adminFamily = randomUUID();
	const legacy = `legacy-admin-${stamp}@example.com`, legacyAlias = `legacy-alias-${stamp}@example.com`;
	const admin = `person-admin-${stamp}@example.com`, adminHousehold = `person-household-${stamp}@example.com`;
	t.after(async () => {
		await db()`delete from families where id in (${legacyFamily}, ${adminFamily})`;
		await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`;
	});
	// A household whose legacy roles say admin, but no person on it is an admin.
	await db()`insert into families (id, name, email, phone, password_hash, roles) values (${legacyFamily}, 'Legacy Admin', ${legacy}, '', '', ${['admin']})`;
	await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, roles) values (${randomUUID()}, ${legacyFamily}, ${legacy}, true, now(), ${[]}), (${randomUUID()}, ${legacyFamily}, ${legacyAlias}, false, now(), ${[]})`;
	// A person who is an admin; their household's other address is not.
	await db()`insert into families (id, name, email, phone, password_hash, roles) values (${adminFamily}, 'Person Admin', ${adminHousehold}, '', '', ${['guardian']})`;
	await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, roles) values (${randomUUID()}, ${adminFamily}, ${adminHousehold}, true, now(), ${[]}), (${randomUUID()}, ${adminFamily}, ${admin.toUpperCase()}, false, now(), ${['admin']})`;

	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ id: `re_${calls.length}` })); });
	const result = await notifyStaff(`Tour request ${stamp}`, 'Body', { kind: 'staff.inquiry' });
	assert.equal(result.delivered, true);
	const sent = resendCalls(calls).flatMap((call) => JSON.parse(call.options.body).to);
	assert.ok(sent.includes(office), 'STAFF_NOTIFY_EMAIL gets it');
	assert.ok(sent.includes(admin), 'a person-level admin gets it');
	for (const address of [legacy, legacyAlias, adminHousehold]) assert.ok(!sent.includes(address), `${address} must not get a staff alert`);

	// `except` still drops an address that already got the family's own copy.
	calls.length = 0;
	await notifyStaff(`Tour request again ${stamp}`, 'Body', { kind: 'staff.inquiry', except: [admin.toUpperCase()] });
	const again = resendCalls(calls).flatMap((call) => JSON.parse(call.options.body).to);
	assert.ok(again.includes(office));
	assert.ok(!again.includes(admin));
});

test('a 429 then success is retried and logged as delivered', { skip: !process.env.DATABASE_URL }, async (t) => {
	live(t);
	const { db, dbReady, sendEmail } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'error', () => {});
	const stamp = Date.now();
	const to = `retry-ok-${stamp}@example.com`;
	t.after(async () => { await db()`delete from email_log where recipient = ${to}`; });
	let tries = 0;
	t.mock.method(globalThis, 'fetch', async () => (++tries === 1
		? new Response('{"message":"Too many requests"}', { status: 429, headers: { 'retry-after': '0' } })
		: new Response(JSON.stringify({ id: `re_${stamp}` }))));
	assert.deepEqual(await sendEmail({ to, subject: 'Retry', text: 'Body', template: 'account.setup' }), { delivered: true });
	assert.equal(tries, 2);
	const rows = await db()`select delivered, reason, resend_id from email_log where recipient = ${to}`;
	assert.deepEqual(rows.map((row) => ({ ...row })), [{ delivered: true, reason: '', resend_id: `re_${stamp}` }], 'one log row, delivered');
});

test('a persistent 429 is rejected only after the retries run out; other 4xx are not retried', { skip: !process.env.DATABASE_URL }, async (t) => {
	live(t);
	const { db, dbReady, sendEmail } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'warn', () => {});
	const errors = [];
	t.mock.method(console, 'error', (...args) => errors.push(args));
	const stamp = Date.now();
	const to = `retry-fail-${stamp}@example.com`, bad = `retry-422-${stamp}@example.com`;
	t.after(async () => { await db()`delete from email_log where recipient in (${to}, ${bad})`; });
	let tries = 0;
	t.mock.method(globalThis, 'fetch', async () => { tries++; return new Response('slow down', { status: 429 }); });
	assert.deepEqual(await sendEmail({ to, subject: 'Limited', text: 'Body', template: 'account.setup' }), { delivered: false, reason: 'resend-rejected' });
	assert.equal(tries, 4, 'the first try and 3 retries');
	assert.equal(errors.length, 1, 'rejected is logged once, at the end');
	const rows = await db()`select delivered, reason from email_log where recipient = ${to}`;
	assert.deepEqual(rows.map((row) => ({ ...row })), [{ delivered: false, reason: 'resend-rejected' }]);

	// A Retry-After beyond the wait budget gives up instead of hanging the request.
	process.env.RESEND_RETRY_MAX_WAIT_MS = '1000';
	tries = 0;
	globalThis.fetch.mock.mockImplementation(async () => { tries++; return new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }); });
	const started = Date.now();
	assert.deepEqual(await sendEmail({ to, subject: 'Limited long', text: 'Body', template: 'account.setup' }), { delivered: false, reason: 'resend-rejected' });
	assert.equal(tries, 1);
	assert.ok(Date.now() - started < 1000);

	tries = 0;
	globalThis.fetch.mock.mockImplementation(async () => { tries++; return new Response('bad', { status: 422 }); });
	assert.deepEqual(await sendEmail({ to: bad, subject: 'Bad', text: 'Body', template: 'account.setup' }), { delivered: false, reason: 'resend-rejected' });
	assert.equal(tries, 1, 'a 422 is final');
});

test('Resend sends are paced; short circuits are not', { skip: !process.env.DATABASE_URL }, async (t) => {
	live(t, { RESEND_MIN_INTERVAL_MS: '80' });
	t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'info', () => {});
	const { db, dbReady, sendEmail } = await import('@tca/school');
	await dbReady();
	const stamp = Date.now();
	t.after(async () => { await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`; });
	const starts = [];
	t.mock.method(globalThis, 'fetch', async () => { starts.push(Date.now()); return new Response('{}'); });
	for (let i = 0; i < 4; i++) await sendEmail({ to: `pace${i}-${stamp}@example.com`, subject: 'Pace', text: `Body ${i}`, template: 'account.setup' });
	assert.equal(starts.length, 4);
	for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 75, `gap ${starts[i] - starts[i - 1]} ms`);
	// Concurrent sends queue up too.
	starts.length = 0;
	await Promise.all([0, 1, 2].map((i) => sendEmail({ to: `pacec${i}-${stamp}@example.com`, subject: 'Pace', text: `Body ${i}`, template: 'account.setup' })));
	starts.sort((a, b) => a - b);
	for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 75, `concurrent gap ${starts[i] - starts[i - 1]} ms`);

	// No recipient and no key return at once, without waiting a turn (paced, these three would take 240 ms or more).
	await sendEmail({ to: `pace-last-${stamp}@example.com`, subject: 'Pace', text: 'Last', template: 'account.setup' });
	const before = Date.now();
	assert.deepEqual(await sendEmail({ to: ' ', subject: 'x', text: 'x', template: 'account.setup' }), { delivered: false, reason: 'no-recipient' });
	delete process.env.RESEND_API_KEY;
	for (let i = 0; i < 3; i++) assert.equal((await sendEmail({ to: `none${i}-${stamp}@example.com`, subject: 'x', text: 'x', template: 'account.setup' })).reason, 'resend-not-configured');
	assert.ok(Date.now() - before < 160, `short circuits are not paced (${Date.now() - before} ms)`);
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const idempotencyKey = (options) => options.headers['Idempotency-Key'];

test('every retry of one send carries the same Idempotency-Key; different sends get different keys', { skip: !process.env.DATABASE_URL }, async (t) => {
	live(t);
	const { db, dbReady, sendEmail } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'error', () => {});
	const stamp = Date.now();
	t.after(async () => { await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`; });
	const keys = [];
	let tries = 0;
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		keys.push(idempotencyKey(options));
		return ++tries <= 2 ? new Response('busy', { status: tries === 1 ? 503 : 500 }) : new Response(JSON.stringify({ id: `re_${tries}` }));
	});
	assert.equal((await sendEmail({ to: `idem-a-${stamp}@example.com`, subject: 'Idem', text: 'A', template: 'account.setup' })).delivered, true);
	assert.equal(keys.length, 3, 'two 5xx retries then success');
	assert.match(keys[0], /^[0-9a-f-]{36}$/);
	assert.ok(keys.every((key) => key === keys[0]), 'one key across every attempt of the send');
	await sendEmail({ to: `idem-b-${stamp}@example.com`, subject: 'Idem', text: 'B', template: 'account.setup' });
	assert.equal(keys.length, 4);
	assert.notEqual(keys[3], keys[0], 'a different send gets a different key');
});

test('a send whose pacing slot is past the pacing deadline goes at once instead of queueing', { skip: !process.env.DATABASE_URL }, async (t) => {
	await pause(400); // let any slot from an earlier test pass
	live(t, { RESEND_MIN_INTERVAL_MS: '400', RESEND_PACING_MAX_WAIT_MS: '100' });
	t.mock.method(console, 'error', () => {});
	const { db, dbReady, sendEmail } = await import('@tca/school');
	await dbReady();
	const stamp = Date.now();
	t.after(async () => { await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`; });
	const starts = [];
	t.mock.method(globalThis, 'fetch', async () => { starts.push(Date.now()); return new Response('{}'); });
	await sendEmail({ to: `deadline-a-${stamp}@example.com`, subject: 'Deadline', text: 'A', template: 'account.setup' });
	// The next slot is ~400 ms out, beyond the 100 ms pacing deadline: B sends now and does not take the slot.
	let began = Date.now();
	await sendEmail({ to: `deadline-b-${stamp}@example.com`, subject: 'Deadline', text: 'B', template: 'account.setup' });
	assert.ok(starts[1] - began < 100, `waited ${starts[1] - began} ms past the pacing deadline`);
	// With a deadline beyond the slot, C still waits its turn (the slot B left alone).
	process.env.RESEND_PACING_MAX_WAIT_MS = '1000';
	began = Date.now();
	await sendEmail({ to: `deadline-c-${stamp}@example.com`, subject: 'Deadline', text: 'C', template: 'account.setup' });
	assert.ok(starts[2] - starts[0] >= 390, `C waited for its turn (${starts[2] - starts[0]} ms after A)`);
	assert.equal(starts.length, 3);
});

test('a board send that times out while waiting for its pacing turn is never sent afterwards', { skip: !process.env.DATABASE_URL }, async (t) => {
	await pause(400);
	live(t, { RESEND_MIN_INTERVAL_MS: '300', CONTEXT: 'production', BOARD_EMAILS: undefined });
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'error', () => {});
	const { db, dbReady, sendEmail, deliverOutbox } = await import('@tca/school');
	await dbReady();
	const stamp = Date.now();
	const member = `board-pace-${stamp}@example.com`, memberId = randomUUID(), id = randomUUID(), key = `test-pace-abort:${stamp}`;
	t.after(async () => {
		await db()`delete from board_outbox where id = ${id}`;
		await db()`delete from board_members where id = ${memberId}`;
		await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`;
	});
	await db()`insert into board_members (id, email, name) values (${memberId}, ${member}, 'Pace Board')`;
	await db()`insert into board_outbox (id, kind, dedupe_key, to_email, subject, body_text, related_id) values (${id}, 'oncall-interview', ${key}, ${member}, 'Paced board', 'Body', ${key})`;
	const sent = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => { sent.push(JSON.parse(options.body).to.join(',')); return new Response(JSON.stringify({ id: `re_${sent.length}` })); });
	// Take the current slot so the board send has to queue ~300 ms, past its 50 ms timeout.
	await sendEmail({ to: `pace-first-${stamp}@example.com`, subject: 'First', text: 'Body', template: 'account.setup' });
	assert.equal(await deliverOutbox(id, { env: { RESEND_API_KEY: 'fake-test-key', CONTEXT: 'production' }, timeoutMs: 50 }), 'failed');
	assert.match((await db()`select error from board_outbox where id = ${id}`)[0].error, /timed out/);
	await pause(500); // well past the slot it was waiting for
	assert.deepEqual(sent, [`pace-first-${stamp}@example.com`], 'the timed-out board email never reached Resend');
	const rows = await db()`select delivered, reason from email_log where recipient = ${member}`;
	assert.deepEqual(rows.map((row) => ({ ...row })), [{ delivered: false, reason: 'aborted' }]);
});

test('no retry starts after the retry deadline', { skip: !process.env.DATABASE_URL }, async (t) => {
	live(t, { RESEND_RETRY_BASE_MS: '60', RESEND_RETRY_DEADLINE_MS: '100' });
	const { db, dbReady, sendEmail } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'error', () => {});
	const stamp = Date.now();
	const to = `retry-deadline-${stamp}@example.com`;
	t.after(async () => { await db()`delete from email_log where recipient = ${to}`; });
	const starts = [];
	t.mock.method(globalThis, 'fetch', async () => { starts.push(Date.now()); return new Response('slow down', { status: 429 }); });
	const began = Date.now();
	assert.deepEqual(await sendEmail({ to, subject: 'Deadline', text: 'Body', template: 'account.setup' }), { delivered: false, reason: 'resend-rejected' });
	// Waits of 60 then 120 ms: the second retry would start ~180 ms in, past the 100 ms deadline.
	assert.equal(starts.length, 2);
	assert.ok(starts.every((start) => start - began <= 100), JSON.stringify(starts.map((start) => start - began)));
});

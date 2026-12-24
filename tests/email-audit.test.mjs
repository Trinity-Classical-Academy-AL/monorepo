import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Never a real send: every test that reaches Resend mocks fetch and restores the key afterwards.
function env(t, values) {
	for (const [key, value] of Object.entries(values)) {
		const old = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old);
	}
}

const repo = new URL('..', import.meta.url).pathname;
function sources(dir, out = []) {
	for (const name of readdirSync(join(repo, dir))) {
		// Build output (functions-dist is the bundled copy of these same sources) is not source.
		if (name === 'node_modules' || name === 'dist' || name === 'functions-dist' || name.startsWith('.')) continue;
		const path = join(dir, name);
		if (statSync(join(repo, path)).isDirectory()) sources(path, out);
		else if (/\.(ts|tsx|mjs|js|astro)$/.test(name)) out.push(path);
	}
	return out;
}
/** The text of a call starting at `start` (the opening parenthesis), balanced. */
function callText(source, start) {
	let depth = 0;
	for (let i = start; i < source.length; i++) {
		if (source[i] === '(') depth++;
		else if (source[i] === ')' && --depth === 0) return source.slice(start, i + 1);
	}
	return source.slice(start);
}

test('every send names what it is: sendEmail carries a template, notifyStaff a kind, and each key is known', async () => {
	const { EMAILS } = await import('../packages/school/src/email-catalog.ts');
	const { directEmailKeys } = await import('../packages/school/src/email-kinds.ts');
	const known = new Set([...EMAILS.map((item) => item.key), ...directEmailKeys()]);
	let sends = 0, alerts = 0;
	for (const file of [...sources('packages/school/src'), ...sources('portal/src'), ...sources('src'), ...sources('netlify')]) {
		const source = readFileSync(join(repo, file), 'utf8');
		// sendEmail({...}), (options.send || sendEmail)({...}) and an injected deliver({...}).
		for (const match of source.matchAll(/(?:\bsendEmail\)?|\bdeliver)\s*\(\s*\{/g)) {
			const call = callText(source, match.index + match[0].lastIndexOf('('));
			sends++;
			assert.match(call, /\btemplate\s*[:,}]/, `${file}: sendEmail without a template key: ${call.slice(0, 120)}`);
			for (const [, key] of call.matchAll(/template:\s*'([^']+)'/g)) assert.ok(known.has(key), `${file}: unknown email key ${key}`);
		}
		for (const match of source.matchAll(/\bnotifyStaff\s*\(/g)) {
			if (/function\s+$/.test(source.slice(Math.max(0, match.index - 20), match.index))) continue;
			const call = callText(source, match.index + match[0].length - 1);
			alerts++;
			assert.match(call, /\bkind:/, `${file}: notifyStaff without a kind: ${call.slice(0, 120)}`);
			const keys = [...call.slice(call.indexOf('kind:')).matchAll(/'(staff\.[a-z-]+)'/g)].map((m) => m[1]);
			assert.ok(keys.length, `${file}: notifyStaff kind should be a literal key`);
			for (const key of keys) assert.ok(known.has(key), `${file}: unknown staff alert ${key}`);
		}
	}
	assert.ok(sends >= 8, `found ${sends} direct sends`);
	assert.ok(alerts >= 17, `found ${alerts} staff alerts`);
});

test('labels: catalog names, staff alerts, test sends, and legacy rows without a key', async () => {
	const { emailLabel } = await import('../packages/school/src/email-audit.ts');
	assert.equal(emailLabel(''), 'Unlabeled (legacy)');
	assert.equal(emailLabel('account.setup'), 'Finish creating your account');
	assert.equal(emailLabel('staff.inquiry'), 'New inquiry (staff alert)');
	assert.equal(emailLabel('test:account.setup'), 'Test send · Finish creating your account');
	assert.equal(emailLabel('something.new'), 'something.new');
});

test('filters parse from the URL with safe defaults', async () => {
	const { parseAuditFilters, AUDIT_MAX } = await import('../packages/school/src/email-audit.ts');
	assert.deepEqual(parseAuditFilters(new URLSearchParams('')), { q: '', template: '', result: '', range: '30', limit: 100 });
	assert.deepEqual(parseAuditFilters(new URLSearchParams('q= ada &template=tour.booked&result=failed&range=7&limit=150')), { q: 'ada', template: 'tour.booked', result: 'failed', range: '7', limit: 200 });
	assert.deepEqual(parseAuditFilters(new URLSearchParams('result=nope&range=9&limit=999999')), { q: '', template: '', result: '', range: '30', limit: AUDIT_MAX });
	assert.equal(parseAuditFilters(new URLSearchParams('limit=-4')).limit, 100);
});

test('Resend status: only with a key, never throws', async (t) => {
	const { resendStatus } = await import('../packages/school/src/email-audit.ts');
	env(t, { RESEND_API_KEY: undefined, DEV_LOCAL: undefined });
	assert.deepEqual(await resendStatus('re_1', async () => { throw new Error('must not fetch'); }), { ok: false, error: 'No RESEND_API_KEY in this environment.' });
	process.env.RESEND_API_KEY = 'fake-test-key';
	const seen = [];
	assert.deepEqual(await resendStatus('re_1', async (url, init) => { seen.push([url, init.headers.authorization]); return new Response(JSON.stringify({ last_event: 'delivered' })); }), { ok: true, lastEvent: 'delivered' });
	assert.deepEqual(seen, [['https://api.resend.com/emails/re_1', 'Bearer fake-test-key']]);
	assert.deepEqual(await resendStatus('re_1', async () => new Response('nope', { status: 500 })), { ok: false, error: 'Resend answered 500.' });
	assert.deepEqual(await resendStatus('re_1', async () => { throw new Error('offline'); }), { ok: false, error: 'Couldn’t reach Resend.' });
	assert.equal((await resendStatus('../x', async () => new Response('{}'))).ok, false);
});

test('email_log captures the Resend id and the body; logging never breaks or repeats a send', { skip: !process.env.DATABASE_URL }, async (t) => {
	env(t, { RESEND_API_KEY: 'fake-test-key', DEV_LOCAL: undefined, SCHOOL_NOTIFY_WEBHOOK_URL: undefined });
	const { db, dbReady, sendEmail, EMAIL_BODY_CAP } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'warn', () => {});
	const stamp = Date.now();
	const to = `audit-${stamp}@example.com`;
	t.after(async () => { await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`; });
	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ id: `re_${stamp}` }), { status: 200 }); });

	const result = await sendEmail({ to, subject: 'Audit subject', text: 'Plain body', html: '<p>Html body</p>', template: 'account.setup' });
	assert.deepEqual(result, { delivered: true }, 'the caller sees the same result as before');
	const [row] = await db()`select template, delivered, reason, resend_id, body_text, body_html from email_log where recipient = ${to}`;
	assert.deepEqual({ ...row }, { template: 'account.setup', delivered: true, reason: '', resend_id: `re_${stamp}`, body_text: 'Plain body', body_html: '<p>Html body</p>' });

	// Huge bodies are cut; a 2xx without JSON still counts as sent, with no id.
	globalThis.fetch.mock.mockImplementation(async (url, options) => { calls.push({ url, options }); return new Response('ok', { status: 200 }); });
	const big = `big-${stamp}@example.com`;
	assert.deepEqual(await sendEmail({ to: big, subject: 'Big', text: 'x'.repeat(EMAIL_BODY_CAP + 50), html: 'y'.repeat(EMAIL_BODY_CAP * 2), template: 'staff.digest' }), { delivered: true });
	const [cut] = await db()`select resend_id, length(body_text) as t, length(body_html) as h from email_log where recipient = ${big}`;
	assert.deepEqual({ ...cut }, { resend_id: null, t: EMAIL_BODY_CAP, h: EMAIL_BODY_CAP });

	// Rejected: logged as such, with the body.
	globalThis.fetch.mock.mockImplementation(async () => new Response('bad', { status: 422 }));
	const rejected = `rejected-${stamp}@example.com`;
	assert.deepEqual(await sendEmail({ to: rejected, subject: 'Nope', text: 'Body', template: 'tour.booked' }), { delivered: false, reason: 'resend-rejected' });
	const [bad] = await db()`select delivered, reason, body_text, resend_id from email_log where recipient = ${rejected}`;
	assert.deepEqual({ ...bad }, { delivered: false, reason: 'resend-rejected', body_text: 'Body', resend_id: null });

	// The log table is unavailable: the email still goes, exactly once, and the caller gets its result.
	globalThis.fetch.mock.mockImplementation(async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ id: 're_x' })); });
	const before = calls.length;
	await db()`alter table email_log rename to email_log_offline`;
	try {
		assert.deepEqual(await sendEmail({ to: `offline-${stamp}@example.com`, subject: 'Offline log', text: 'Body', template: 'account.setup' }), { delivered: true });
	} finally {
		await db()`alter table email_log_offline rename to email_log`;
	}
	assert.equal(calls.length - before, 1, 'one send, no retry');
});

test('turned-off and test sends are logged with their copy and a distinct key', { skip: !process.env.DATABASE_URL }, async (t) => {
	env(t, { RESEND_API_KEY: undefined, DEV_LOCAL: undefined });
	const { db, dbReady, sendTemplate, setEmailEnabled, emailSwitches } = await import('@tca/school');
	await dbReady();
	t.mock.method(console, 'info', () => {});
	const stamp = Date.now();
	const to = `switch-${stamp}@example.com`;
	const had = (await emailSwitches())['classroom.missing'];
	t.after(async () => {
		await db()`delete from email_log where recipient = ${to}`;
		if (had === undefined) await db()`update settings set value = value - 'classroom.missing' where key = 'email_switches'`;
		else await setEmailEnabled('classroom.missing', had);
	});
	await setEmailEnabled('classroom.missing', false);
	const vars = { name: 'Ada', student: 'Noah', assignment: 'Spelling', subject: 'English', link: 'https://example.com' };
	assert.deepEqual(await sendTemplate('classroom.missing', to, vars), { delivered: false, reason: 'turned-off' });
	assert.deepEqual(await sendTemplate('account.setup', to, { name: 'Ada', link: 'https://example.com/x' }, undefined, { test: true }), { delivered: false, reason: 'resend-not-configured' });
	const rows = await db()`select template, reason, body_text is not null as text, body_html is not null as html from email_log where recipient = ${to} order by id`;
	assert.deepEqual(rows.map((row) => ({ ...row })), [
		{ template: 'classroom.missing', reason: 'turned-off', text: true, html: true },
		{ template: 'test:account.setup', reason: 'resend-not-configured', text: true, html: true },
	]);
});

test('audit log: SQL search, filters, summary, paging and the detail row', { skip: !process.env.DATABASE_URL }, async (t) => {
	const { db, dbReady, listEmailLog, emailLogSummary, getEmailLogEntry, loggedTemplates, parseAuditFilters } = await import('@tca/school');
	await dbReady();
	const stamp = Date.now();
	const mark = `auditq${stamp}`;
	const at = (days) => new Date(Date.now() - days * 86400000).toISOString();
	const rows = [
		[at(0.1), 'tour.booked', `ada-${mark}@example.com`, `Tour ${mark}`, true, ''],
		[at(0.2), 'tour.booked', `ada-${mark}@example.com`, `Tour again ${mark}`, true, ''],
		[at(1.5), 'staff.inquiry', `office-${mark}@example.com`, `New inquiry ${mark}`, true, ''],
		[at(3), 'classroom.missing', `bea-${mark}@example.com`, `Missing ${mark}`, false, 'turned-off'],
		[at(10), '', `ada-${mark}@example.com`, `Legacy ${mark}`, true, ''],
		[at(12), 'tour.booked', `cy-${mark}@example.com`, `Rejected ${mark}`, false, 'resend-rejected'],
		[at(40), 'tour.booked', `old-${mark}@example.com`, `Old ${mark}`, false, 'duplicate'],
	];
	for (const [when, template, recipient, subject, delivered, reason] of rows) {
		await db()`insert into email_log (at, template, recipient, subject, delivered, reason) values (${when}, ${template}, ${recipient}, ${subject}, ${delivered}, ${reason})`;
	}
	t.after(async () => { await db()`delete from email_log where subject like ${`%${mark}`}`; });
	const f = (query) => parseAuditFilters(new URLSearchParams(`q=${mark}&${query}`));
	const subjects = async (query) => (await listEmailLog(f(query))).rows.map((row) => row.subject.replace(` ${mark}`, ''));

	assert.deepEqual(await subjects('range=all'), ['Tour', 'Tour again', 'New inquiry', 'Missing', 'Legacy', 'Rejected', 'Old'], 'newest first');
	assert.deepEqual(await subjects(''), ['Tour', 'Tour again', 'New inquiry', 'Missing', 'Legacy', 'Rejected'], '30 days by default');
	assert.deepEqual(await subjects('range=7'), ['Tour', 'Tour again', 'New inquiry', 'Missing']);
	assert.deepEqual(await subjects('range=1'), ['Tour', 'Tour again']);
	assert.deepEqual(await subjects('range=all&template=tour.booked'), ['Tour', 'Tour again', 'Rejected', 'Old']);
	assert.deepEqual(await subjects('range=all&template=_none'), ['Legacy']);
	assert.deepEqual(await subjects('range=all&template=group:staff'), ['New inquiry']);
	assert.deepEqual(await subjects('range=all&result=sent'), ['Tour', 'Tour again', 'New inquiry', 'Legacy']);
	assert.deepEqual(await subjects('range=all&result=failed'), ['Rejected']);
	assert.deepEqual(await subjects('range=all&result=turned-off'), ['Missing']);
	assert.deepEqual(await subjects('range=all&result=duplicate'), ['Old']);
	// Search covers recipient and subject, case-insensitively, with LIKE characters taken literally.
	assert.deepEqual((await listEmailLog(parseAuditFilters(new URLSearchParams(`q=BEA-${mark}&range=all`)))).rows.map((row) => row.template), ['classroom.missing']);
	assert.deepEqual((await listEmailLog(parseAuditFilters(new URLSearchParams(`q=${mark}%25&range=all`)))).rows, []);

	const page = await listEmailLog({ ...f('range=all'), limit: 3 });
	assert.equal(page.rows.length, 3);
	assert.equal(page.more, true);
	assert.equal((await listEmailLog({ ...f('range=all'), limit: 7 })).more, false);

	const legacy = (await listEmailLog(f('range=all&template=_none'))).rows[0];
	assert.equal(legacy.label, 'Unlabeled (legacy)');
	assert.equal(legacy.hasBody, false);

	const summary = await emailLogSummary(f('range=all&result=sent'));
	assert.deepEqual({ ...summary, byTemplate: undefined, byRecipient: undefined }, { total: 7, sent: 4, failed: 1, turnedOff: 1, duplicate: 1, notSent: 0, recipients: 5, byTemplate: undefined, byRecipient: undefined }, 'the summary ignores the result filter');
	assert.deepEqual(summary.byTemplate[0], { template: 'tour.booked', label: 'Tour booked', count: 4, sent: 2 });
	assert.deepEqual(summary.byRecipient[0], { recipient: `ada-${mark}@example.com`, count: 3 });

	const templates = await loggedTemplates();
	assert.ok(templates.some((item) => item.value === '_none' && item.label === 'Unlabeled (legacy)'));
	assert.ok(templates.some((item) => item.value === 'tour.booked' && item.label === 'Tour booked'));

	const entry = await getEmailLogEntry(legacy.id);
	assert.equal(entry.bodyText, null);
	assert.equal(entry.bodyHtml, null);
	assert.equal(entry.resendId, '');
	assert.equal(await getEmailLogEntry('not-a-number'), null);
	assert.equal(await getEmailLogEntry('999999999999'), null);
});

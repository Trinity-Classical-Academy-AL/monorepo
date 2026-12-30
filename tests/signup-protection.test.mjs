import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// Bot protection on the portal's public forms: the Turnstile check, the sign-in and reset email limits
// (with a response that never says a limit was hit), the "Sign-up not finished" label and the board summary.
// Outside services are mocked at global fetch, so the real verify and send paths run.

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const loopback = () => process.env.DATABASE_URL && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname);
after(async () => { if (process.env.DATABASE_URL) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });

/** Set (or, with undefined, unset) env vars for one test. */
function withEnv(t, values) {
	const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
	const apply = (set) => { for (const [key, value] of Object.entries(set)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
	apply(values);
	t.after(() => apply(saved));
}
const mockFetch = (t, handler) => { const real = globalThis.fetch; globalThis.fetch = handler; t.after(() => { globalThis.fetch = real; }); };
const quiet = (t) => { const logged = []; t.mock.method(console, 'error', (...args) => logged.push(args.join(' '))); return logged; };
const formWith = (token) => { const form = new FormData(); if (token !== undefined) form.set('cf-turnstile-response', token); return form; };

// ---- Turnstile ----

test('Turnstile: skipped, with no widget and no network call, when neither key is set', async (t) => {
	const { turnstileError, turnstileSiteKey } = await import('../portal/src/lib/turnstile.ts');
	withEnv(t, { TURNSTILE_SITE_KEY: undefined, TURNSTILE_SECRET_KEY: undefined });
	mockFetch(t, async () => { throw new Error('no call expected'); });
	assert.equal(await turnstileError(formWith()), '');
	assert.equal(turnstileSiteKey(), '');
});

test('Turnstile: a missing token is refused without asking Cloudflare', async (t) => {
	const { turnstileError, turnstileSiteKey } = await import('../portal/src/lib/turnstile.ts');
	withEnv(t, { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' });
	mockFetch(t, async () => { throw new Error('no call expected'); });
	assert.equal(await turnstileError(formWith()), 'Please complete the check and try again.');
	assert.equal(await turnstileError(formWith('x'.repeat(2049))), 'Please complete the check and try again.');
	assert.equal(turnstileSiteKey(), 'site');
});

test('Turnstile: the token is checked with siteverify; only success passes', async (t) => {
	const { turnstileError } = await import('../portal/src/lib/turnstile.ts');
	withEnv(t, { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' });
	const logged = quiet(t);
	const calls = [];
	let answer = () => Response.json({ success: true });
	mockFetch(t, async (url, init) => { calls.push({ url: String(url), method: init.method, body: Object.fromEntries(new URLSearchParams(String(init.body))) }); return answer(); });
	assert.equal(await turnstileError(formWith('good')), '');
	assert.deepEqual(calls, [{ url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify', method: 'POST', body: { secret: 'secret', response: 'good' } }]);
	answer = () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
	assert.equal(await turnstileError(formWith('bad')), 'Please complete the check and try again.');
	assert.equal(logged.length, 0, 'a failed visitor check is not our error');
	// Cloudflare down or our secret wrong: still refused, and logged for us.
	for (const broken of [() => { throw new Error('network down'); }, () => new Response('oops', { status: 502 }), () => Response.json({ success: false, 'error-codes': ['invalid-input-secret'] })]) {
		answer = broken;
		const before = logged.length;
		assert.equal(await turnstileError(formWith('good')), 'Please complete the check and try again.');
		assert.equal(logged.length, before + 1);
	}
	assert.ok(logged.every((line) => !line.includes('good')), 'tokens are never logged');
});

test('Turnstile: only one key set fails closed and is logged', async (t) => {
	const { turnstileError } = await import('../portal/src/lib/turnstile.ts');
	const logged = quiet(t);
	mockFetch(t, async () => { throw new Error('no call expected'); });
	withEnv(t, { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: undefined });
	assert.match(await turnstileError(formWith('good')), /isn’t available right now/);
	delete process.env.TURNSTILE_SITE_KEY; process.env.TURNSTILE_SECRET_KEY = 'secret';
	assert.match(await turnstileError(formWith('good')), /isn’t available right now/);
	assert.equal(logged.length, 2);
	assert.match(logged[1], /TURNSTILE_SITE_KEY/);
});

test('every public form that can email a typed address has the widget and checks it before acting', () => {
	for (const [page, action] of [['index', 'beginPortalEmail(email'], ['forgot', 'requestPasswordReset(email'], ['interested', 'createInquiry({'], ['interview', 'createInquiry(parsed.input)']]) {
		const source = read(`portal/src/pages/${page}.astro`);
		assert.match(source, /<Turnstile \/>/, `${page}: widget`);
		const check = source.indexOf('await turnstileError(form)');
		assert.ok(check > 0 && check < source.indexOf(action), `${page}: checked first`);
	}
	// A refused check keeps what they typed.
	for (const field of ['email', 'name', 'phone', 'message']) assert.match(read('portal/src/pages/interested.astro'), new RegExp(`value\\('${field}'\\)`), field);
	// Resend posts to "/", which checks it.
	assert.match(read('portal/src/pages/sent.astro'), /<form[^>]*action="\/"[^>]*>[\s\S]*<Turnstile \/>[\s\S]*<\/form>/);
	const lib = read('portal/src/lib/turnstile.ts');
	assert.match(lib, /process\.env\.TURNSTILE_SECRET_KEY/);
	assert.doesNotMatch(lib, /import\.meta\.env/);
	assert.match(read('.env.example'), /^TURNSTILE_SITE_KEY=$/m);
	assert.match(read('.env.example'), /^TURNSTILE_SECRET_KEY=$/m);
});

// ---- Client address ----

test('clientKey trusts a host header only on that host', async (t) => {
	const { clientKey } = await import('../portal/src/lib/security.ts');
	const request = (headers) => new Request('https://x.example', { headers });
	const all = { 'x-nf-client-connection-ip': '198.51.100.1', 'x-real-ip': '198.51.100.2', 'x-forwarded-for': '203.0.113.7, 10.0.0.1' };
	withEnv(t, { NETLIFY: undefined, SITE_ID: undefined, RAILWAY_ENVIRONMENT: undefined });
	assert.equal(clientKey(request(all)), '203.0.113.7');
	assert.equal(clientKey(request({})), 'local');
	process.env.NETLIFY = 'true';
	assert.equal(clientKey(request(all)), '198.51.100.1');
	// Netlify sets NETLIFY for builds only; its running functions have SITE_ID.
	delete process.env.NETLIFY; process.env.SITE_ID = 'abc';
	assert.equal(clientKey(request(all)), '198.51.100.1');
	process.env.RAILWAY_ENVIRONMENT = 'production';
	assert.equal(clientKey(request(all)), '198.51.100.2', 'Railway wins, even with a copied SITE_ID');
	delete process.env.SITE_ID;
	assert.equal(clientKey(request({ 'x-forwarded-for': '203.0.113.7' })), '203.0.113.7');
});

test('clientKey counts an IPv6 network (/64) as one client', async (t) => {
	const { clientKey } = await import('../portal/src/lib/security.ts');
	withEnv(t, { NETLIFY: undefined, SITE_ID: undefined, RAILWAY_ENVIRONMENT: undefined });
	const key = (ip) => clientKey(new Request('https://x.example', { headers: { 'x-forwarded-for': ip } }));
	assert.equal(key('2001:db8:1:2:aaaa::1'), key('2001:0DB8:1:2:bbbb:cccc:dddd:1'));
	assert.equal(key('2001:db8::1'), key('2001:db8:0:0:5::'));
	assert.notEqual(key('2001:db8:1:2::1'), key('2001:db8:1:3::1'));
	assert.equal(key('::ffff:203.0.113.7'), '203.0.113.7');
	assert.equal(key('not:an:address'), 'not:an:address');
});

test('clientCountry reads the geo Netlify gives the function; anything else is unknown', async () => {
	const { clientCountry } = await import('../portal/src/lib/security.ts');
	const country = (geo) => clientCountry({ netlify: { context: { geo } } });
	assert.equal(country({ country: { code: 'US', name: 'United States' } }), 'US');
	assert.equal(country({ country: { code: 'de' } }), 'DE');
	// 'mock' is what the adapter's dev server says; XX and T1 are codes for an unknown place and Tor.
	for (const code of ['mock', 'XX', 'T1', '', ' ', 'USA', 7, null, undefined, {}]) assert.equal(country({ country: { code } }), '', String(code));
	for (const geo of [{}, null, undefined, 'US', { country: 'US' }, { country: null }]) assert.equal(country(geo), '', JSON.stringify(geo));
	// Railway and other hosts have no Netlify context.
	for (const locals of [{}, undefined, null, { netlify: {} }, { netlify: { context: null } }]) assert.equal(clientCountry(locals), '');
});

// ---- Email limits ----

/** The school package with a mocked Resend; `sent` lists who was emailed. */
async function mailbox(t) {
	withEnv(t, { DEV_LOCAL: undefined, RESEND_API_KEY: 're_test_not_a_key', RESEND_MIN_INTERVAL_MS: '0', RESEND_RETRY_BASE_MS: '0' });
	const box = { sent: [], mode: 'ok' };
	mockFetch(t, async (url, init) => {
		if (!String(url).startsWith('https://api.resend.com/')) throw new Error(`unexpected fetch ${url}`);
		if (box.mode === 'throw') throw new Error('network down');
		if (box.mode === 'reject') return new Response('bad', { status: 422 });
		box.sent.push(...JSON.parse(init.body).to);
		return Response.json({ id: `re_${box.sent.length}` });
	});
	const school = await import('@tca/school');
	await school.dbReady();
	const stamp = randomUUID().slice(0, 8);
	const sql = school.db();
	t.after(async () => {
		await sql`delete from families where email like ${`%${stamp}@example.com`}`;
		await sql`delete from activity where summary like ${`%${stamp}@example.com started a portal account`}`;
		await sql`delete from auth_attempts where key like ${`%${stamp}%`}`;
	});
	const age = (minutes) => sql`update auth_attempts set created_at = created_at - make_interval(mins => ${minutes}) where key like ${`%${stamp}%`}`;
	const families = async (email) => (await sql`select 1 from families where email = ${email}`).length;
	return { ...school, sql, box, age, families, stamp, at: (name) => `${name}-${stamp}@example.com` };
}
const skip = (t) => loopback() ? false : (t.skip('DATABASE_URL is not a loopback database'), true);

test('sign-in email: one per address per 15 minutes, three per 24 hours, and the answer never changes', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, box, age, at, families } = await mailbox(t);
	const email = at('one');
	const go = (address = email) => beginPortalEmail(address, '', { ip: '' });
	assert.equal((await go()).step, 'sent');
	assert.equal((await go(email.toUpperCase())).step, 'sent', 'same answer');
	assert.deepEqual(box.sent, [email]);
	for (const total of [2, 3, 3]) { await age(16); assert.equal((await go()).step, 'sent'); assert.equal(box.sent.length, total); }
	await age(24 * 60);
	await go();
	assert.equal(box.sent.length, 4, 'a day later it sends again');
	assert.equal(await families(email), 1);
	await go(at('two'));
	assert.equal(box.sent.at(-1), at('two'), 'another address is unaffected');
});

/** Per-IP limits by country: `undefined` is a caller with no country at all (Railway, local dev). */
const IP_LIMITS = [['US', 30, 100], ['', 30, 100], [undefined, 30, 100], ['DE', 5, 20]];

for (const [country, quarterHour, day] of IP_LIMITS) {
	test(`sign-in email, country ${country || (country === '' ? 'unknown' : 'not given')}: ${quarterHour} per IP per 15 minutes, ${day} per 24 hours; past that no account and no email`, async (t) => {
		if (skip(t)) return;
		const { beginPortalEmail, box, age, at, families, stamp } = await mailbox(t);
		const ip = `ip-${stamp}`;
		let n = 0;
		const go = async () => { const email = at(`n${++n}`); const result = await beginPortalEmail(email, '', { ip, country }); assert.equal(result.step, 'sent', 'same answer'); return email; };
		for (let i = 0; i < quarterHour; i++) await go();
		assert.equal(box.sent.length, quarterHour);
		assert.equal(await families(await go()), 0);
		assert.equal(box.sent.length, quarterHour);
		await beginPortalEmail(at('elsewhere'), '', { ip: `other-${stamp}`, country });
		assert.equal(box.sent.pop(), at('elsewhere'), 'another IP is unaffected');
		while (box.sent.length < day) {
			await age(16);
			const more = Math.min(quarterHour, day - box.sent.length), before = box.sent.length;
			for (let i = 0; i < more; i++) await go();
			assert.equal(box.sent.length, before + more);
		}
		await age(16);
		assert.equal(await families(await go()), 0, 'the day is used up');
		assert.equal(box.sent.length, day);
	});

	test(`reset email, country ${country || (country === '' ? 'unknown' : 'not given')}: ${quarterHour} per IP per 15 minutes, ${day} per 24 hours`, async (t) => {
		if (skip(t)) return;
		const { requestPasswordReset, box, sql, age, at, stamp } = await mailbox(t);
		let n = 0;
		const go = async () => {
			const email = at(`r${++n}`);
			await sql`insert into families (id, name, email, phone, password_hash) values (${randomUUID()}, 'Reset', ${email}, '', 'x')`;
			return requestPasswordReset(email, { ip: `ip-${stamp}`, country });
		};
		for (let i = 0; i < quarterHour; i++) assert.ok((await go()).verifyUrl);
		assert.deepEqual(await go(), { verifyUrl: null, email: null }, 'as for an unknown email');
		assert.equal(box.sent.length, quarterHour);
		while (box.sent.length < day) {
			await age(16);
			const more = Math.min(quarterHour, day - box.sent.length);
			for (let i = 0; i < more; i++) assert.ok((await go()).verifyUrl);
		}
		await age(16);
		assert.deepEqual(await go(), { verifyUrl: null, email: null }, 'the day is used up');
		assert.equal(box.sent.length, day);
	});
}

test('sign-in email: simultaneous posts cannot slip past the limit', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, box, at, stamp } = await mailbox(t);
	await Promise.all(Array.from({ length: 9 }, (_, i) => beginPortalEmail(at(`burst${i}`), '', { ip: `burst-${stamp}`, country: 'DE' })));
	assert.equal(box.sent.length, 5);
});

test('sign-in email: a failed send can be retried at once, but still counts for the IP', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, box, at, sql, stamp } = await mailbox(t);
	const email = at('retry'), ip = `ip-${stamp}`;
	const count = async (key) => (await sql`select 1 from auth_attempts where key = ${key}`).length;
	quiet(t);
	box.mode = 'reject';
	await beginPortalEmail(email, '', { ip });
	box.mode = 'throw';
	await assert.rejects(beginPortalEmail(email, '', { ip }));
	assert.deepEqual([await count(email), await count(ip)], [0, 2]);
	box.mode = 'ok';
	await beginPortalEmail(email, '', { ip });
	assert.deepEqual(box.sent, [email]);
	// No mail service (local dev): nothing was sent, so nothing counts.
	delete process.env.RESEND_API_KEY;
	t.mock.method(console, 'info', () => {});
	await beginPortalEmail(at('dev'), '', { ip });
	assert.deepEqual([await count(at('dev')), await count(ip)], [0, 3]);
});

test('sign-in email: an account with a password still goes to the password page', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, finishPortalSetup, box, at } = await mailbox(t);
	const begun = await beginPortalEmail(at('done'), '', { ip: '' });
	await finishPortalSetup({ token: new URL(begun.verifyUrl).searchParams.get('token'), firstName: 'Ann', lastName: 'Example', password: 'long enough password' });
	assert.equal((await beginPortalEmail(at('done'), '', { ip: '' })).step, 'password');
	assert.equal(box.sent.length, 1);
});

test('reset email: limited per address and per IP, answering as it does for an unknown email', async (t) => {
	if (skip(t)) return;
	const { requestPasswordReset, box, sql, at, stamp } = await mailbox(t);
	const make = (email) => sql`insert into families (id, name, email, phone, password_hash) values (${randomUUID()}, 'Reset', ${email}, '', 'x')`;
	const unknown = await requestPasswordReset(at('nobody'), { ip: '' });
	await make(at('r0'));
	for (let i = 0; i < 3; i++) assert.ok((await requestPasswordReset(at('r0'), { ip: '' })).verifyUrl);
	assert.deepEqual(await requestPasswordReset(at('r0'), { ip: '' }), unknown);
	assert.equal(box.sent.length, 3);
	for (let i = 1; i <= 6; i++) { await make(at(`r${i}`)); await requestPasswordReset(at(`r${i}`), { ip: `ip-${stamp}`, country: 'DE' }); }
	assert.equal(box.sent.length, 8, 'five for the IP');
	const { beginPortalEmail } = await import('@tca/school');
	await beginPortalEmail(at('fresh'), '', { ip: `ip-${stamp}`, country: 'DE' });
	assert.equal(box.sent.length, 9, 'reset and sign-in emails are counted apart');
});

test('the sign-in and reset pages pass the client address and country to the limits', () => {
	assert.match(read('portal/src/pages/index.astro'), /beginPortalEmail\(email, [^\n]*\{ ip: clientKey\(Astro\.request\), country: clientCountry\(Astro\.locals\) \}\)/);
	assert.match(read('portal/src/pages/forgot.astro'), /requestPasswordReset\(email, \{ ip: clientKey\(Astro\.request\), country: clientCountry\(Astro\.locals\) \}\)/);
});

// ---- "Sign-up not finished" ----

test('label: self-started and unfinished, staff-created, and finished accounts', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, finishPortalSetup, grantAccess, listFamilyAccounts, sql, at } = await mailbox(t);
	const { milestone, accountEntry } = await import('../portal/src/lib/next-step.ts');
	const row = (account, over = {}) => ({ account, stage: 'account', tour: '', inquiries: [], applications: [], updates: [], ...over });
	const show = async (email, over) => {
		const account = (await listFamilyAccounts()).find((item) => item.email === email);
		return [milestone(row(account, over)).label, accountEntry(account).title];
	};
	const unfinished = ['Sign-up not finished', 'Sign-up not finished'], added = ['Added by staff', 'Added by staff'];
	const staffFamily = (email) => sql`insert into families (id, name, email, phone, password_hash, roles) values (${randomUUID()}, '', ${email}, '', '', '{prospect}')`;

	const begun = await beginPortalEmail(at('self'), '', { ip: '' });
	assert.deepEqual(await show(at('self')), unfinished);
	await finishPortalSetup({ token: new URL(begun.verifyUrl).searchParams.get('token'), firstName: 'Ann', lastName: 'Example', password: 'long enough password' });
	assert.deepEqual(await show(at('self')), ['Signed up', 'Created a portal account']);

	await staffFamily(at('staff'));
	assert.deepEqual(await show(at('staff')), added);
	// They later ask for a sign-in link and don't use it: staff still added them.
	await beginPortalEmail(at('staff'), '', { ip: '' });
	assert.deepEqual(await show(at('staff')), added);
	await grantAccess({ email: at('granted'), roles: ['board'], by: 'test', notify: false });
	assert.deepEqual(await show(at('granted')), added);

	// A sign-up that was deleted, then added again by staff.
	await beginPortalEmail(at('again'), '', { ip: '' });
	await sql`update activity set created_at = created_at - interval '3 days' where summary = ${`${at('again')} started a portal account`}`;
	await sql`delete from families where email = ${at('again')}`;
	await staffFamily(at('again'));
	assert.deepEqual(await show(at('again')), added);

	// What they did since outranks it, as for any account.
	await beginPortalEmail(at('asked'), '', { ip: '' });
	assert.equal((await show(at('asked'), { inquiries: [{ contactType: 'inquiry', status: 'new' }] }))[0], 'Inquired');
	assert.match(read('portal/src/pages/admin/families/[id].astro'), /accountEntry\(/);
	assert.match(read('portal/src/components/pages/families/FamilySheet.astro'), /accountEntry\(/);
});

test('label and Contact status together: the setup email is no contact, and an opened email leaves the label alone', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, listFamilyAccounts, listIncoming, loadContactEvidence, box, sql, at } = await mailbox(t);
	const { buildDirectory } = await import('../portal/src/lib/pages/families.ts');
	const { nextStep } = await import('../portal/src/lib/next-step.ts');
	const { markProspectEmailed } = await import('../packages/school/src/incoming/repository.ts');
	const email = at('both');
	t.after(() => sql`delete from inquiries where email = ${email}`);
	const show = async () => {
		const row = buildDirectory(await listFamilyAccounts(), await listIncoming(), [], Date.now(), [], await loadContactEvidence()).find((item) => item.emails.includes(email));
		const step = nextStep(row);
		return [step.title, step.key, row.contact.state];
	};
	await beginPortalEmail(email, '', { ip: '' });
	assert.deepEqual(box.sent, [email]);
	assert.deepEqual(await show(), ['Sign-up not finished', 'none', 'none']);
	// The click is kept on a placeholder inquiry: the family still hasn't inquired or finished signing up.
	const [family] = await sql`select id from families where email = ${email}`;
	await markProspectEmailed(String(family.id), 'office@example.com', { env: { DEV_LOCAL: '1', DATABASE_URL: process.env.DATABASE_URL } });
	assert.deepEqual(await show(), ['Sign-up not finished', 'none', 'opened']);
});

// ---- Board daily summary ----

test('board summary: a self-started account counts from the day its setup is finished, once', async (t) => {
	if (skip(t)) return;
	const { beginPortalEmail, finishPortalSetup, composeBoardDailySummary, sql, at } = await mailbox(t);
	const HOUR = 3600000, now = new Date(Date.now() + 1000);
	const listed = async (email, when = now) => (await composeBoardDailySummary(when)).body.includes(email);
	const begun = await beginPortalEmail(at('slow'), '', { ip: '' });
	await beginPortalEmail(at('bot'), '', { ip: '' });
	await sql`insert into families (id, name, email, phone, password_hash, roles) values (${randomUUID()}, '', ${at('staff')}, '', '', '{prospect}')`;
	assert.deepEqual([await listed(at('slow')), await listed(at('bot')), await listed(at('staff'))], [false, false, true]);
	// Started 30 hours ago, finished now: it is news today, though it was created before the window.
	await sql`update families set created_at = created_at - interval '30 hours' where email = ${at('slow')}`;
	await sql`update activity set created_at = created_at - interval '30 hours' where summary = ${`${at('slow')} started a portal account`}`;
	await sql`update email_tokens set expires_at = now() + interval '1 hour' where email = ${at('slow')}`;
	await finishPortalSetup({ token: new URL(begun.verifyUrl).searchParams.get('token'), firstName: 'Slow', lastName: 'Example', password: 'long enough password' });
	const later = new Date(Date.now() + 1000);
	assert.equal(await listed(at('slow'), later), true);
	assert.equal(await listed(at('slow'), new Date(later.getTime() - 24 * HOUR)), false);
	assert.equal(await listed(at('slow'), new Date(later.getTime() + 24 * HOUR)), false, 'only once');
});

// Run against the portal dev server (DEV_LOCAL=1) after seed.mjs: real middleware, real sign-in pages.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db } from '@tca/school';
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(process.env.DATABASE_URL).hostname), 'a local database only');
const sql = db();
// Leave no attempts behind, so repeat runs never reach the limits.
after(async () => { await sql`delete from auth_attempts where kind in ('verify', 'reset-save')`; await sql.end({ timeout: 1 }); });
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));

function browser(session = '') {
	const jar = new Map(session ? [['tca_family_session', session]] : []);
	return async (path, data) => {
		const response = await fetch(base + path, { method: data ? 'POST' : 'GET', redirect: 'manual', headers: { origin: base, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, ...(data ? { body: new URLSearchParams(data) } : {}) });
		for (const cookie of response.headers.getSetCookie()) {
			const pair = cookie.split(';')[0];
			const key = pair.slice(0, pair.indexOf('=')), value = pair.slice(pair.indexOf('=') + 1);
			if (cookie.includes('Expires=Thu, 01 Jan 1970') || value === '' || value === 'deleted') jar.delete(key); else jar.set(key, value);
		}
		const html = await response.text();
		return { status: response.status, location: response.headers.get('location'), html, csrf: html.match(/name="csrf" value="([^"]+)"/)?.[1] };
	};
}
const nextOf = (location) => new URL(location, base).searchParams.get('next');
const pathOf = (location) => { const url = new URL(location, base); return url.pathname + url.search; };

test('signed-out pages go to sign-in with the exact pathname + search; API routes answer 401', async () => {
	const visit = browser();
	for (const page of ['/admin/applications?id=4f0c2a1e-1111-4222-8333-444455556666&tab=notes', '/staff/attendance?date=2026-12-01', '/g/forms/abc?step=2', '/library?section=a%2Fb', '/events', '/admin']) {
		const result = await visit(page);
		assert.equal(result.status, 302, page);
		assert.equal(new URL(result.location, base).pathname, '/', page);
		assert.equal(nextOf(result.location), page, page);
	}
	const api = await visit('/api/badges');
	assert.equal(api.status, 401);
	assert.deepEqual(JSON.parse(api.html), { error: 'Sign in required.' });
});

test('email + password sign-in returns to the page that asked for it', async () => {
	const visit = browser();
	const page = '/events?view=list&from=link';
	const gate = await visit(page);
	const signIn = await visit(gate.location);
	assert.equal(signIn.status, 200);
	const email = await visit(gate.location, { email: seed.pat.email, csrf: signIn.csrf });
	assert.equal(email.status, 302);
	assert.match(email.location, /^\/password\?email=/);
	const password = await visit(email.location);
	const done = await visit(email.location, { password: seed.password, csrf: password.csrf });
	assert.equal(done.status, 303);
	assert.equal(pathOf(done.location), page);
	assert.equal(new URL(done.location).origin, base);
	// Without a remembered page, the same sign-in goes to the role's home.
	const fresh = browser();
	const form = await fresh('/password?email=' + encodeURIComponent(seed.pat.email));
	const home = await fresh('/password?email=' + encodeURIComponent(seed.pat.email), { password: seed.password, csrf: form.csrf });
	assert.equal(pathOf(home.location), '/home');
});

test('already signed in: sign-in with a valid next goes straight there; bad next goes home', async () => {
	for (const [next, expected] of [['/events?x=1', '/events?x=1'], ['//evil.com', '/home'], ['/%5Cevil.com', '/home'], ['https://evil.com', '/home'], ['/sign-out', '/home']]) {
		const visit = browser(seed.cookies.pat);
		const result = await visit('/?next=' + encodeURIComponent(next));
		assert.equal(result.status, 303, next);
		assert.equal(new URL(result.location).origin, base, next);
		assert.equal(pathOf(result.location), expected, next);
	}
});

test('dev role switcher returns to the remembered page', async () => {
	const visit = browser();
	const page = '/events?via=dev';
	const gate = await visit(page);
	await visit(gate.location);
	const result = await visit('/dev/login', { role: 'fresh' });
	assert.equal(result.status, 303);
	assert.equal(pathOf(result.location), page);
});

// Netlify copies the request query onto a Location with no query of its own, so leaving a token link
// must be a page that navigates, never a redirect.
function leavesWithoutToken(result, token, destination, label) {
	assert.equal(result.status, 200, label);
	assert.equal(result.location, null, label);
	assert.equal(result.html.match(/<a href="([^"]*)"/)?.[1], base + destination, label);
	assert.ok(!result.html.includes(token), `${label}: no token in the page`);
}
async function emailToken(purpose, expires = '1 hour') {
	const token = randomBytes(32).toString('base64url');
	const [{ id }] = await sql`select id from families where email = ${seed.pat.email}`;
	await sql`insert into email_tokens (id, family_id, purpose, token_hash, expires_at, email, return_path) values (${randomUUID()}, ${id}, ${purpose}, ${createHash('sha256').update(token).digest('hex')}, now() + ${expires}::interval, ${seed.pat.email}, '')`;
	return token;
}

test('/verify: a live token goes on to /setup; an invalid or expired one leaves without it', async () => {
	const live = await emailToken('verify');
	const forwarded = await browser()(`/verify?token=${live}`);
	assert.equal(forwarded.status, 302);
	assert.equal(pathOf(forwarded.location), `/setup?token=${live}`);
	for (const token of ['not-a-real-token', await emailToken('verify', '-1 hour')]) {
		leavesWithoutToken(await browser()(`/verify?token=${token}`), token, '/reset-expired', token);
	}
});

test('/verify: past the attempt limit, even a live token is left behind', async () => {
	const token = await emailToken('verify');
	const address = `test-${randomUUID()}`;
	await sql`insert into auth_attempts (kind, key) select 'verify', ${address} from generate_series(1, 20)`;
	const response = await fetch(`${base}/verify?token=${token}`, { redirect: 'manual', headers: { 'x-forwarded-for': address } });
	leavesWithoutToken({ status: response.status, location: response.headers.get('location'), html: await response.text() }, token, '/reset-expired', 'limited');
});

test('/reset: an invalid or expired token leaves without it; a live one still saves the password', async () => {
	const save = async (token) => {
		const visit = browser();
		const form = await visit(`/reset?token=${token}`);
		assert.match(form.html, /Choose a new password/);
		// The seed's own password, so the other tests can still sign in.
		return visit(`/reset?token=${token}`, { token, csrf: form.csrf, password: seed.password });
	};
	for (const token of ['not-a-real-token', await emailToken('reset', '-1 hour')]) leavesWithoutToken(await save(token), token, '/reset-expired', token);
	const live = await emailToken('reset');
	const done = await save(live);
	assert.equal(done.status, 200);
	assert.match(done.html, /Password updated/);
	leavesWithoutToken(await save(live), live, '/reset-expired', 'used');
});

test('a signed-in student opening a token link goes to their pages without it', async () => {
	for (const path of ['/verify', '/setup', '/reset']) {
		leavesWithoutToken(await browser(seed.cookies.student)(`${path}?token=dummy-token`), 'dummy-token', '/s', path);
	}
});

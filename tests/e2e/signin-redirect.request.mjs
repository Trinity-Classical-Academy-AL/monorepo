// Run against the portal dev server (DEV_LOCAL=1) after seed.mjs: real middleware, real sign-in pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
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

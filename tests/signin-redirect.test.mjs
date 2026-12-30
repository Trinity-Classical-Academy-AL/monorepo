import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { safeNext, signInRedirect, rememberNext, pendingNext, landingAfterAuth, beginGoogleState } from '../portal/src/lib/security.ts';

const target = '/admin/applications?id=4f0c2a1e-1111-4222-8333-444455556666&tab=notes';
const protectedPages = [target, '/staff/attendance?date=2026-12-01', '/g/forms/abc?step=2', '/handbook?section=dress-code', '/home', '/admin', '/teaching', '/events?view=list&x=%2F'];
const rejected = [
	null, undefined, '', 'https://evil.com', 'http://evil.com/admin', '//evil.com', '///evil.com', '/\\evil.com', '\\evil.com', '/%5Cevil.com', '/%5cevil.com',
	'/%2F%2Fevil.com', '/%2fevil.com/..', 'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', '/admin\r\nSet-Cookie: x=1', '/admin%0d%0aLocation:%20//evil.com',
	'/admin\n', '/admin\t', ' /admin', '/ad min', '/admin%00', '/admin%E0%A4%A', '/admin/é', 'admin', '.', '../admin', '/' + 'a'.repeat(2001),
	// Auth pages would loop back to sign-in.
	'/', '/?next=/admin', '/signup', '/password?email=a@b.c', '/sent', '/verify?token=x', '/setup?token=x', '/forgot', '/reset?token=x', '/reset-expired',
	'/google-unavailable', '/sign-out', '/SIGN-OUT', '/sign-out/', '/./sign-out', '/admin/../sign-out', '/%73ign-out', '/auth/google', '/auth/google/callback?code=x',
];

function cookies() {
	const values = new Map();
	return { values, get: (key) => values.has(key) ? { value: values.get(key) } : undefined, set: (key, value) => values.set(key, value), delete: (key) => values.delete(key) };
}

test('one validator: protected pages with their query are kept exactly', () => {
	for (const value of protectedPages) assert.equal(safeNext(value), value, value);
	assert.equal(safeNext('/admin#frag'), '/admin');
	assert.equal(safeNext('/rsvp/../admin?x=1'), '/admin?x=1');
});

test('one validator: open redirects, header injection and auth loops fall back to the default', () => {
	for (const value of rejected) assert.equal(safeNext(value), null, JSON.stringify(value));
	for (const value of rejected) {
		const jar = cookies();
		rememberNext(jar, true, value ?? '');
		assert.equal(landingAfterAuth(jar, ['admin']), '/admin', JSON.stringify(value));
	}
});

test('signed-out guard sends the full pathname + search to sign-in', () => {
	for (const page of protectedPages) {
		const location = signInRedirect(new URL(page, 'https://portal.test'));
		const url = new URL(location, 'https://portal.test');
		assert.equal(url.pathname, '/');
		assert.equal(url.searchParams.get('next'), page);
		assert.equal(url.origin, 'https://portal.test');
	}
	// Nothing worth returning to: plain sign-in.
	assert.equal(signInRedirect(new URL('https://portal.test/sign-out')), '/');
	assert.equal(signInRedirect(new URL('https://portal.test/admin?q=%0a')), '/');
});

test('middleware: pages redirect with the return, API routes answer 401 JSON', () => {
	const middleware = readFileSync(new URL('../portal/src/middleware.ts', import.meta.url), 'utf8');
	assert.match(middleware, /context\.redirect\(signInRedirect\(context\.url\)\)/);
	assert.match(middleware, /path\.startsWith\('\/api\/'\) \|\| path\.startsWith\('\/admin\/api\/'\)\) return Response\.json\([^)]*\{ status: 401 \}\)/);
	// The return is remembered on every sign-in entry point (email, password, Google).
	assert.match(middleware, /\['\/', '\/signup', '\/password', '\/auth\/google'\]\.includes\(path\)/);
});

test('every sign-in lands on the remembered page once', () => {
	for (const roles of [['admin'], ['staff'], ['guardian'], ['prospect'], []]) {
		const jar = cookies();
		rememberNext(jar, true, target);
		assert.equal(pendingNext(jar), target);
		assert.equal(landingAfterAuth(jar, roles), target);
		assert.equal(pendingNext(jar), null);
	}
});

test('dev role switcher returns to the remembered page like every other sign-in', () => {
	const login = readFileSync(new URL('../portal/src/dev/login.ts', import.meta.url), 'utf8');
	assert.doesNotMatch(login, /roleHome/);
	// The fresh-family path calls landingAfterAuth directly; dev accounts go through signInLanding (lib/landing.ts),
	// which is landingAfterAuth with the person's own access, as on every real sign-in.
	assert.equal(login.match(/landingAfterAuth\(context\.cookies/g)?.length, 1);
	assert.equal(login.match(/signInLanding\(context\.cookies/g)?.length, 1);
	assert.match(readFileSync(new URL('../portal/src/lib/landing.ts', import.meta.url), 'utf8'), /return landingAfterAuth\(cookies, roles, email\)/);
});

test('email link carries the return through the token, even in another browser', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, beginPortalEmail, portalTokenLive } = await import('@tca/school');
	const email = `redirect-${randomUUID()}@example.com`;
	try {
		const result = await beginPortalEmail(email, target);
		assert.deepEqual(await portalTokenLive(new URL(result.verifyUrl).searchParams.get('token')), { email, next: target });
		for (const bad of ['//evil.com', '/sign-out', 'javascript:alert(1)']) {
			const other = await beginPortalEmail(`other-${randomUUID()}-${email}`, bad);
			assert.equal((await portalTokenLive(new URL(other.verifyUrl).searchParams.get('token'))).next, null, bad);
		}
	} finally {
		await db()`delete from families where email like ${'%' + email}`;
	}
});

test('Google sign-in returns to the protected page with its query', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { GET } = await import('../portal/src/pages/auth/google/callback.ts');
	const { db } = await import('@tca/school');
	const originalFetch = globalThis.fetch;
	const original = { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };
	const email = `google-redirect-${randomUUID()}@example.com`;
	const sub = randomUUID();
	try {
		process.env.GOOGLE_CLIENT_ID = 'local-test';
		process.env.GOOGLE_CLIENT_SECRET = 'local-test';
		globalThis.fetch = async (url) => {
			if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'local-test' });
			if (url === 'https://www.googleapis.com/oauth2/v3/userinfo') return Response.json({ sub, email, given_name: 'Google', family_name: 'Redirect', email_verified: true });
			throw new Error('Unexpected provider request');
		};
		for (const [next, expected] of [[target, target], ['//evil.com', '/home']]) {
			const jar = cookies();
			rememberNext(jar, false, next);
			const state = beginGoogleState(jar, false);
			const url = new URL('http://127.0.0.1/auth/google/callback');
			url.searchParams.set('code', 'local-test');
			url.searchParams.set('state', state);
			const result = await GET({ url, request: new Request(url), cookies: jar, redirect: (location, status = 302) => new Response(null, { status, headers: { location } }) });
			assert.equal(result.status, 303);
			assert.equal(result.headers.get('location'), 'http://127.0.0.1' + expected);
		}
	} finally {
		globalThis.fetch = originalFetch;
		if (original.id === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = original.id;
		if (original.secret === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = original.secret;
		await db()`delete from families where email = ${email}`;
	}
});

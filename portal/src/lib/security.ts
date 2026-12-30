import { randomBytes } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { tokensMatch, safeNext } from '@tca/school';
export { safeNext } from '@tca/school';

const COOKIE = 'tca_csrf';

export function csrfToken(cookies: import('astro').AstroCookies, secure: boolean): string {
	const current = cookies.get(COOKIE)?.value;
	if (current) return current;
	const token = randomBytes(32).toString('base64url');
	cookies.set(COOKIE, token, { httpOnly: true, sameSite: 'lax', path: '/', secure });
	return token;
}

export function csrfOk(cookies: import('astro').AstroCookies, form: FormData): boolean {
	const expected = cookies.get(COOKIE)?.value ?? '';
	const provided = String(form.get('csrf') ?? '');
	return Boolean(expected) && tokensMatch(provided, expected);
}

/** The same check for a JSON request, which sends its token in the x-csrf-token header (or, for feedback, the body). */
export function csrfTokenOk(cookies: import('astro').AstroCookies, provided: unknown): boolean {
	const expected = cookies.get(COOKIE)?.value ?? '';
	return Boolean(expected) && typeof provided === 'string' && tokensMatch(provided, expected);
}

/**
 * The caller's address, for rate limits. A host's own header is trusted only on that host: anywhere
 * else a client could send it. Netlify sets NETLIFY for builds and SITE_ID for running functions.
 */
export function clientKey(request: Request): string {
	const trusted = process.env.RAILWAY_ENVIRONMENT ? 'x-real-ip' : process.env.NETLIFY || process.env.SITE_ID ? 'x-nf-client-connection-ip' : '';
	const address = (trusted && request.headers.get(trusted)?.trim()) || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
	return address ? network(address) : 'local';
}

/** One IPv6 connection has a whole /64 to pick addresses from, so that network counts as one client. */
function network(address: string): string {
	const mapped = address.replace(/^::ffff:/i, '');
	if (isIPv4(mapped)) return mapped;
	if (!isIPv6(address) || address.includes('.')) return address;
	const [head, tail] = address.split('%')[0].split('::');
	const groups = head ? head.split(':') : [];
	if (tail !== undefined) {
		const end = tail ? tail.split(':') : [];
		groups.push(...Array<string>(8 - groups.length - end.length).fill('0'), ...end);
	}
	return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/**
 * The caller's two-letter country code, or '' when unknown, for the email limits. Netlify gives each
 * function the visitor's geo, which its Astro adapter puts in `locals.netlify.context`; a visitor
 * can't set that. Railway has no geo, so everyone there is unknown and gets the standard limits.
 */
export function clientCountry(locals: unknown): string {
	const code = (locals as { netlify?: { context?: { geo?: { country?: { code?: unknown } | null } | null } | null } } | null | undefined)?.netlify?.context?.geo?.country?.code;
	const country = typeof code === 'string' ? code.trim().toUpperCase() : '';
	return /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : '';
}

const AFTER_LOGIN = 'tca_after_login';

/** Where someone lands after signing in: Admin, else Staff, else their family home. */
/** What a student's own sign-in can open: their pages, their badges, sending feedback, and signing out. */
export function studentPathAllowed(path: string): boolean {
	return path === '/s' || path.startsWith('/s/') || path === '/sign-out' || path === '/api/badges' || path === '/api/feedback';
}

export function roleHome(roles: string[], sessionEmail = ''): string {
	if (roles.includes('student')) return '/s';
	if (roles.includes('admin')) return '/admin';
	// Board without Admin: Families is their page (Overview isn't open to them).
	if (roles.includes('board')) return '/admin/families';
	if (roles.includes('staff')) return '/staff';
	if (roles.includes('guardian')) return '/g';
	return '/home';
}

export function wantsTour(next: string | null): boolean {
	return next === 'tour' || next === '/tour';
}

export function rememberTour(cookies: import('astro').AstroCookies, secure: boolean) {
	rememberNext(cookies, secure, '/tour');
}

export function rememberNext(cookies: import('astro').AstroCookies, secure: boolean, next: string | null) {
	if (next === null) return;
	const path = safeNext(next);
	if (!path) { cookies.delete(AFTER_LOGIN, { path: '/' }); return; }
	cookies.set(AFTER_LOGIN, path, { httpOnly: true, sameSite: 'lax', path: '/', secure, maxAge: 60 * 60 });
}

export function pendingNext(cookies: import('astro').AstroCookies): string | null {
	return safeNext(cookies.get(AFTER_LOGIN)?.value);
}

/** Sign-in that returns to this page (pathname + search) once someone has signed in. */
export function signInRedirect(url: URL): string {
	const next = safeNext(url.pathname + url.search);
	return next ? `/?next=${encodeURIComponent(next)}` : '/';
}

export function landingAfterAuth(cookies: import('astro').AstroCookies, roles: string[], sessionEmail = ''): string {
	const path = pendingNext(cookies);
	cookies.delete(AFTER_LOGIN, { path: '/' });
	return path || roleHome(roles, sessionEmail);
}

const GOOGLE_STATE = 'tca_google_state';

export function beginGoogleState(cookies: import('astro').AstroCookies, secure: boolean, link = ''): string {
	const nonce = randomBytes(32).toString('base64url');
	cookies.set(GOOGLE_STATE, JSON.stringify({ nonce, next: pendingNext(cookies), link }), {
		httpOnly: true, sameSite: 'lax', path: '/', secure, maxAge: 10 * 60,
	});
	return nonce;
}

export function consumeGoogleState(cookies: import('astro').AstroCookies, state: string): { next: string | null; link: string } | null {
	const raw = cookies.get(GOOGLE_STATE)?.value;
	cookies.delete(GOOGLE_STATE, { path: '/' });
	try {
		const stored = JSON.parse(raw || 'null');
		if (!state || typeof stored?.nonce !== 'string' || !tokensMatch(state, stored.nonce)) return null;
		return { next: safeNext(stored.next), link: typeof stored.link === 'string' ? stored.link : '' };
	} catch { return null; }
}

export function originOk(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (!origin) return true;
	try {
		return new URL(origin).host === new URL(request.url).host;
	} catch {
		return false;
	}
}

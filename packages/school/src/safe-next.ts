const BASE = 'http://portal.invalid';
// Sign-in, sign-up and sign-out pages: returning to one of these would loop.
const AUTH_PATHS = new Set(['/', '/signup', '/password', '/sent', '/verify', '/setup', '/forgot', '/reset', '/reset-expired', '/google-unavailable', '/sign-out']);

/**
 * A same-origin return path (pathname + search) that is safe to redirect to after
 * sign-in, or null. Only relative paths of printable ASCII pass (no "//", backslashes,
 * spaces or control characters, raw or percent-encoded), and never an auth page.
 */
export function safeNext(value: string | null | undefined): string | null {
	if (value === 'tour') return '/tour';
	if (typeof value !== 'string' || value.length > 2000) return null;
	if (!/^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/.test(value)) return null;
	let decoded: string;
	let url: URL;
	try {
		decoded = decodeURIComponent(value);
		url = new URL(value, BASE);
	} catch {
		return null;
	}
	if (/^[/\\]{2}|[\\\x00-\x1f\x7f]/.test(decoded) || url.origin !== BASE) return null;
	const path = decodeURIComponent(url.pathname).toLowerCase().replace(/\/+$/, '') || '/';
	if (AUTH_PATHS.has(path) || path.startsWith('/auth/')) return null;
	return url.pathname + url.search;
}

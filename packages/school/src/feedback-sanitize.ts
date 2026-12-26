/**
 * Keeps secrets out of feedback reports. Pure and import-free: the server runs it on everything it
 * saves (feedback.ts), and the portal's feedback button runs it before sending (scripts/feedback.ts).
 */
const REDACTED = '[redacted]';
export const FEEDBACK_LIST_MAX = 20;
const STRING_MAX = 1000;
const URL_MAX = 2000;
const KEYS_MAX = 40;
const DEPTH_MAX = 5;
const METADATA_MAX = 64_000;

const SENSITIVE_PARAMS = new Set([
	'token', 'code', 'password', 'passwd', 'secret', 'key', 'auth', 'session', 'cookie', 'csrf', 'sig', 'signature',
	'apikey', 'api_key', 'access_token', 'refresh_token', 'id_token',
]);
const SENSITIVE_KEY = /pass(?:word|wd|code)|secret|token|cookie|authorization|csrf|xsrf|credential|api[-_]?key|session[-_]?id/i;
const JWT = /\beyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g;
const hasJwt = (value: string) => value.search(JWT) !== -1;

/** A parameter name that carries a secret: one on the list, or a compound of one (resetToken, x-api-key). */
function sensitiveParam(name: string): boolean {
	const lower = name.trim().toLowerCase();
	if (SENSITIVE_PARAMS.has(lower) || SENSITIVE_KEY.test(lower)) return true;
	return lower.split(/[^a-z0-9]+/).some((part) => SENSITIVE_PARAMS.has(part));
}

/** Postgres text and jsonb refuse NUL and lone surrogates; cut last, so a split emoji is cleaned too. */
export function cleanFeedbackText(value: unknown, max: number): string {
	if (typeof value !== 'string') return '';
	return value.slice(0, max).replace(/\u0000/g, '').replace(/\p{Surrogate}/gu, '');
}

/** A long run of letters and digits (a token), not a heading's anchor such as #4-2-attendance-policy. */
function tokenLike(value: string): boolean {
	if (hasJwt(value)) return true;
	if ((value.match(/[A-Za-z0-9]{20,}/g) ?? []).some((run) => /\d/.test(run) && /[A-Za-z]/.test(run))) return true;
	return (value.match(/[\w-]{32,}/g) ?? []).some((run) => /\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run));
}

function safeHash(hash: string): string {
	const value = hash.replace(/^#/, '');
	if (!value) return '';
	let plain = value;
	try { plain = decodeURIComponent(value); } catch { /* keep it as written */ }
	if (tokenLike(plain)) return '';
	if (plain.split(/[?&]/).some((pair) => pair.includes('=') && sensitiveParam(pair.slice(0, pair.indexOf('='))))) return '';
	return `#${value}`;
}

/** An http(s) or same-site address without its secrets. '' when it isn't one (javascript:, data:, nonsense). */
export function sanitizeFeedbackUrl(rawUrl: string, depth = 0): string {
	const raw = cleanFeedbackText(rawUrl, 8000).trim();
	if (!raw) return '';
	const relative = raw.startsWith('/') && !raw.startsWith('//');
	let url: URL;
	try { url = new URL(raw, relative ? 'http://relative.invalid' : undefined); } catch { return ''; }
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
	url.username = '';
	url.password = '';
	for (const [name, value] of [...url.searchParams]) {
		if (sensitiveParam(name) || hasJwt(value)) url.searchParams.delete(name);
		// A return address (?next=/reset?token=…) can carry a secret of its own.
		else if (/^(?:https?:\/)?\//i.test(value)) {
			const nested = depth < 2 ? sanitizeFeedbackUrl(value, depth + 1) : '';
			if (nested) url.searchParams.set(name, nested);
			else url.searchParams.delete(name);
		}
	}
	url.hash = safeHash(url.hash);
	const path = url.pathname.replace(JWT, REDACTED);
	return `${relative ? '' : url.origin}${path}${url.search}${url.hash}`.slice(0, URL_MAX);
}

/** Free text (an error message, a user agent) with anything secret-shaped blanked out. */
export function redactFeedbackText(value: unknown, max = STRING_MAX): string {
	return cleanFeedbackText(value, max * 4)
		.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (url) => sanitizeFeedbackUrl(url) || REDACTED)
		.replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${REDACTED}`)
		.replace(JWT, REDACTED)
		.replace(/\b(tca_\w+)=[^;\s"',]+/gi, `$1=${REDACTED}`)
		.replace(/([?&](?:code|key|auth|session|sig|signature)=)[^&#\s"']+/gi, `$1${REDACTED}`)
		.replace(/((?:pass(?:word|wd|code)|secret|token|cookie|authorization|csrf|api[-_]?key)["']?\s*[=:]\s*["']?)(?!\[redacted\]|(?:Bearer|Basic) \[)[^\s"',;&]+/gi, `$1${REDACTED}`)
		.slice(0, max);
}

function clean(value: unknown, key: string, depth: number): unknown {
	if (typeof value === 'string') return /^(?:url|href|page|source|filename)$/i.test(key) ? sanitizeFeedbackUrl(value) || redactFeedbackText(value) : redactFeedbackText(value);
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'boolean' || value === null) return value;
	if (typeof value !== 'object' || depth >= DEPTH_MAX) return undefined;
	// The newest entries say the most about what just went wrong.
	if (Array.isArray(value)) return value.slice(-FEEDBACK_LIST_MAX).map((item) => clean(item, key, depth + 1)).filter((item) => item !== undefined);
	const out: Record<string, unknown> = {};
	for (const [name, item] of Object.entries(value).slice(0, KEYS_MAX)) {
		if (SENSITIVE_KEY.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name)) continue;
		const kept = clean(item, name, depth + 1);
		if (kept !== undefined) out[redactFeedbackText(name, 80)] = kept;
	}
	return out;
}

/** Browser details safe to keep: no secret-named keys, no tokens in the text, and capped in every direction. */
export function sanitizeFeedbackMetadata(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const out = clean(raw, '', 0) as Record<string, unknown>;
	if (JSON.stringify(out).length <= METADATA_MAX) return out;
	return { truncated: true, ...Object.fromEntries(Object.entries(out).filter(([, value]) => typeof value !== 'object')) };
}

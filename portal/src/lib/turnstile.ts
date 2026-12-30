/**
 * Cloudflare Turnstile on the public forms that create an account or email a typed address
 * (sign-in and its resend, password reset, the inquiry forms). Setting both keys turns it on; with
 * neither set (local dev, tests) there is no widget and no check. The keys are read when a request
 * runs, so the same build works on any host.
 */
const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TRY_AGAIN = 'Please complete the check and try again.';
const UNAVAILABLE = 'This form isn’t available right now. Please contact the school office.';
/** Cloudflare's own limit on a token's length. */
const TOKEN_MAX = 2048;

const secretKey = () => (process.env.TURNSTILE_SECRET_KEY ?? '').trim();
/** The widget's public key; '' when there is no widget to show. */
export const turnstileSiteKey = () => (process.env.TURNSTILE_SITE_KEY ?? '').trim();

/**
 * '' when the post may go on, else what to tell the visitor. Call it before creating or sending
 * anything. It fails closed: one key without the other, or no answer from Cloudflare, refuses the post.
 */
export async function turnstileError(form: FormData): Promise<string> {
	const site = turnstileSiteKey(), secret = secretKey();
	if (!site && !secret) return '';
	if (!site || !secret) {
		console.error(`[turnstile] ${site ? 'TURNSTILE_SECRET_KEY' : 'TURNSTILE_SITE_KEY'} is not set, so public forms are refused. Set both keys, or neither.`);
		return UNAVAILABLE;
	}
	const token = form.get('cf-turnstile-response');
	if (typeof token !== 'string' || !token || token.length > TOKEN_MAX) return TRY_AGAIN;
	try {
		// No remoteip: a visitor can reach Cloudflare over IPv6 and the portal over IPv4.
		const response = await fetch(VERIFY_URL, { method: 'POST', body: new URLSearchParams({ secret, response: token }), signal: AbortSignal.timeout(8000) });
		if (!response.ok) throw new Error(`siteverify answered ${response.status}`);
		const result = await response.json() as { success?: boolean; 'error-codes'?: string[] };
		if (result.success === true) return '';
		const ours = (result['error-codes'] ?? []).filter((code) => code.endsWith('-secret') || code === 'internal-error');
		if (ours.length) console.error('[turnstile] siteverify refused our request:', ours.join(', '));
	} catch (error) {
		console.error('[turnstile] could not reach siteverify:', error instanceof Error ? error.message : 'unknown error');
	}
	return TRY_AGAIN;
}

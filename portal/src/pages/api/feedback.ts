import type { APIRoute } from 'astro';
import { FEEDBACK_MESSAGE_MAX, createPortalFeedback, logPortalEvent, notifyFeedback, readFeedbackScreenshot, sanitizeFeedbackUrl } from '@tca/school';
import { clientKey, csrfTokenOk } from '../../lib/security.ts';
import { finishAfterResponse } from '../../lib/after-response.ts';
import { feedbackAllowed } from '../../lib/feedback-limit.ts';

/**
 * The feedback button's one address. Open to signed-out pages, so it only ever takes a report in:
 * nothing here reads one back (that is /admin/api/feedback). Who sent it comes from the session the
 * middleware verified; anything the browser claims about a person or role is ignored.
 */
export const prerender = false;

// Netlify stops a request near 6 MB; a 2 MB picture is under 3 MB encoded.
const BODY_MAX = 6 * 1024 * 1024;
// The only browser details kept. Never a name, an email or a role: whoever triages must not mistake a claim for the session.
const METADATA_KEYS = ['clientTimestamp', 'viewport', 'screen', 'devicePixelRatio', 'userAgent', 'platform', 'device', 'recentErrors', 'failedRequests'];

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
	Response.json(body, { status, headers: { 'cache-control': 'private, no-store', ...headers } });

/** The page they were on, on this site: a report can't point whoever triages it at another host. */
function reportedPage(raw: unknown, request: Request, origin: string): string {
	for (const candidate of [raw, request.headers.get('referer')]) {
		if (typeof candidate !== 'string' || !candidate) continue;
		try {
			const url = new URL(candidate, origin);
			if (url.origin === origin) return sanitizeFeedbackUrl(url.href);
		} catch { /* try the next one */ }
	}
	return `${origin}/`;
}

const emailFailed = (id: string, reason: string) => logPortalEvent('error', 'portal_feedback_email_failed', { id, reason });
async function emailReport(id: string, screenshot: { data: Buffer; mime: string } | null) {
	const result = await notifyFeedback(id, screenshot);
	if (!result.delivered && result.reason !== 'dev-local') emailFailed(id, result.reason ?? '');
}

export const POST: APIRoute = async ({ request, cookies, locals, url }) => {
	if (Number(request.headers.get('content-length') ?? 0) > BODY_MAX) return json({ error: 'That report is too large.' }, 413);
	let body: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(await request.text());
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
		body = parsed as Record<string, unknown>;
	} catch {
		return json({ error: 'That report could not be read.' }, 400);
	}
	if (!csrfTokenOk(cookies, request.headers.get('x-csrf-token') ?? body.csrf)) return json({ error: 'This page expired. Refresh it and try again.' }, 403);
	const message = typeof body.message === 'string' ? body.message.trim() : '';
	if (!message) return json({ error: 'Write what you’d like to tell us first.' }, 400);
	if (message.length > FEEDBACK_MESSAGE_MAX) return json({ error: `Keep it under ${FEEDBACK_MESSAGE_MAX} characters.` }, 400);
	if (!feedbackAllowed(clientKey(request))) return json({ error: 'That’s a lot of feedback at once. Try again in a few minutes.' }, 429, { 'retry-after': '600' });

	// A picture that is missing, too big or broken never costs the report.
	const picture = body.screenshotDataUrl ? readFeedbackScreenshot(body.screenshotDataUrl) : null;
	const screenshot = picture && 'data' in picture ? picture : null;
	const screenshotError = picture && 'error' in picture ? picture.error
		: typeof body.screenshotError === 'string' && body.screenshotError ? body.screenshotError
		: body.screenshotStatus === 'skipped' ? '' : 'No screenshot was sent.';
	const claimed = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata as Record<string, unknown> : {};
	const metadata = Object.fromEntries(METADATA_KEYS.filter((key) => Object.hasOwn(claimed, key)).map((key) => [key, claimed[key]]));
	const family = locals.family;
	try {
		const saved = await createPortalFeedback({
			message,
			voiceTranscript: typeof body.voiceTranscript === 'string' ? body.voiceTranscript : null,
			pageUrl: reportedPage(body.pageUrl, request, url.origin),
			pageTitle: typeof body.pageTitle === 'string' ? body.pageTitle : '',
			screenshot,
			screenshotStatus: screenshot ? 'captured' : !picture && body.screenshotStatus === 'skipped' ? 'skipped' : 'failed',
			screenshotError,
			familyId: family?.id ?? null,
			submitterEmail: family ? locals.sessionEmail : '',
			submitterName: family?.name ?? '',
			submitterRoles: family ? locals.roles : [],
			metadata,
		});
		// Saved is saved: a slow or failed email never changes the answer.
		await finishAfterResponse(locals, emailReport(saved.id, screenshot), (error) => emailFailed(saved.id, (error as { code?: string })?.code || (error as Error)?.name || 'error'));
		return json({ ok: true, id: saved.id, screenshotStatus: saved.screenshotStatus }, 201);
	} catch (error) {
		logPortalEvent('error', 'portal_feedback_failed', { code: (error as { code?: string }).code ?? '' });
		return json({ error: 'We couldn’t save that. Try again in a moment.' }, 500);
	}
};

/** Reports are never readable here. */
export const ALL: APIRoute = () => json({ error: 'Method not allowed.' }, 405, { allow: 'POST' });

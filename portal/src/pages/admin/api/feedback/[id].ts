import type { APIRoute } from 'astro';
import { FEEDBACK_STATUSES, getPortalFeedback, isFeedbackStatus, updatePortalFeedbackStatus } from '@tca/school';
import { feedbackJson, refuseNonAdmin, withScreenshotUrl } from '../../../../lib/feedback-admin.ts';
import { csrfTokenOk, originOk } from '../../../../lib/security.ts';

/** One report (admins only), and moving it along: PATCH { status, triageNotes? } with the x-csrf-token header. */
export const prerender = false;
export const GET: APIRoute = async ({ params, locals }) => {
	const refused = refuseNonAdmin(locals);
	if (refused) return refused;
	const item = await getPortalFeedback(params.id ?? '');
	return item ? feedbackJson({ feedback: withScreenshotUrl(item) }) : feedbackJson({ error: 'Not found.' }, 404);
};

export const PATCH: APIRoute = async ({ params, locals, request, cookies }) => {
	const refused = refuseNonAdmin(locals);
	if (refused) return refused;
	// The middleware's cross-site check covers POST only.
	if (!originOk(request)) return feedbackJson({ error: 'Cross-site request blocked.' }, 403);
	const body = await request.json().catch(() => null) as { csrf?: unknown; status?: unknown; triageNotes?: unknown } | null;
	if (!csrfTokenOk(cookies, request.headers.get('x-csrf-token') ?? body?.csrf)) return feedbackJson({ error: 'That request expired. Try again.' }, 403);
	if (!isFeedbackStatus(body?.status)) return feedbackJson({ error: `Unknown status. Use one of: ${FEEDBACK_STATUSES.join(', ')}.` }, 400);
	if (body.triageNotes !== undefined && typeof body.triageNotes !== 'string') return feedbackJson({ error: 'Notes must be text.' }, 400);
	const item = await updatePortalFeedbackStatus(params.id ?? '', { status: body.status, triageNotes: body.triageNotes });
	return item ? feedbackJson({ feedback: withScreenshotUrl(item) }) : feedbackJson({ error: 'Not found.' }, 404);
};

import type { APIRoute } from 'astro';
import { FEEDBACK_STATUSES, isFeedbackStatus, listPortalFeedback } from '@tca/school';
import { feedbackJson, refuseNonAdmin, withScreenshotUrl } from '../../../lib/feedback-admin.ts';

/** Portal feedback, newest first (admins only): ?status=new&limit=50. */
export const prerender = false;
export const GET: APIRoute = async ({ url, locals }) => {
	const refused = refuseNonAdmin(locals);
	if (refused) return refused;
	const status = url.searchParams.get('status') || undefined;
	if (status !== undefined && !isFeedbackStatus(status)) return feedbackJson({ error: `Unknown status. Use one of: ${FEEDBACK_STATUSES.join(', ')}.` }, 400);
	const items = await listPortalFeedback({ status, limit: Number(url.searchParams.get('limit')) || 50 });
	return feedbackJson({ feedback: items.map(withScreenshotUrl) });
};

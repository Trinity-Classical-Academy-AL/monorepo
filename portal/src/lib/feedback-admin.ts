import type { PortalFeedback } from '@tca/school';

/** Answers for /admin/api/feedback. The middleware already limits /admin to admins; each route checks again. */
export const feedbackJson = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });

export function refuseNonAdmin(locals: App.Locals): Response | null {
	if (!locals.family) return feedbackJson({ error: 'Sign in required.' }, 401);
	return locals.roles.includes('admin') ? null : feedbackJson({ error: 'You don’t have access to this.' }, 403);
}

export const withScreenshotUrl = (item: PortalFeedback) => ({
	...item, screenshotUrl: item.screenshotStatus === 'captured' ? `/admin/api/feedback/${item.id}/screenshot` : null,
});

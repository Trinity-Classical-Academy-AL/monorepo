import type { APIRoute } from 'astro';
import { getPortalFeedbackScreenshot } from '@tca/school';
import { feedbackJson, refuseNonAdmin } from '../../../../../lib/feedback-admin.ts';

/** The picture sent with a report (admins only). It can show a family's page, so nothing may keep a copy. */
export const prerender = false;
export const GET: APIRoute = async ({ params, locals }) => {
	const refused = refuseNonAdmin(locals);
	if (refused) return refused;
	const picture = await getPortalFeedbackScreenshot(params.id ?? '');
	if (!picture) return feedbackJson({ error: 'Not found.' }, 404);
	return new Response(new Uint8Array(picture.data), { headers: {
		'content-type': picture.mime, 'content-length': String(picture.data.length),
		'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
	} });
};

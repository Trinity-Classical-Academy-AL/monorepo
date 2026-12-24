import type { APIRoute } from 'astro';
import { handleAdmissionsRequest } from '../../../../../src/lib/admissions/http.ts';
import { frameAncestors, originAllowed, preflight, withCors } from '../../../lib/public-cors.ts';
import { handlePublicForm } from '../../../lib/public-forms.ts';

// The public website's API when it is hosted apart from its functions (built with PUBLIC_API_ORIGIN).
// No session is read here; the middleware lets /api/public/* through without sign-in.
export const prerender = false;

const ADMISSIONS = new Set(['banner', 'banner/flyer', 'tours', 'tour-slots', 'events', 'tour-requests', 'interest', 'updates']);
const refuse = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });

async function answer(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const route = url.pathname.replace(/^\/api\/public\//, '').replace(/\/+$/, '');
	const origin = request.headers.get('origin');
	if (request.method === 'POST' && origin && !originAllowed(origin)) return refuse('Cross-site request blocked.', 403);
	if (route === 'forms') return request.method === 'POST' ? handlePublicForm(request) : refuse('Not found.', 404);
	if (!ADMISSIONS.has(route)) return refuse('Not found.', 404);
	url.pathname = `/api/${route}`;
	const response = await handleAdmissionsRequest(new Request(url, request));
	if (route === 'banner/flyer') response.headers.set('content-security-policy', frameAncestors());
	return response;
}

const handle: APIRoute = async ({ request }) => withCors(request, await answer(request));

export const GET = handle;
export const POST = handle;
export const OPTIONS: APIRoute = ({ request }) => preflight(request);

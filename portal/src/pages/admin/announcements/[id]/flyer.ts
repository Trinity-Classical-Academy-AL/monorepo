import type { APIRoute } from 'astro';
import { announcementFlyerResponse } from '@tca/school';

/** A letter's flyer for the composer, drafts included (admins only: middleware guards /admin). */
export const prerender = false;
export const GET: APIRoute = ({ params, locals, url, request }) =>
	announcementFlyerResponse(params.id || '', { signedIn: Boolean(locals.family) && locals.roles.includes('admin'), staff: true, thumb: url.searchParams.get('thumb') === '1', ifNoneMatch: request.headers.get('if-none-match') });

import type { APIRoute } from 'astro';
import { announcementFlyerResponse } from '@tca/school';

/**
 * A letter's flyer for families (?thumb=1: a PDF's page-1 preview). Only for letters the
 * family Announcements page shows: sent, in the portal, not prospective. Middleware already
 * sends signed-out visitors to sign-in and keeps /g to guardians.
 */
export const prerender = false;
export const GET: APIRoute = ({ params, locals, url, request }) =>
	announcementFlyerResponse(params.id || '', { signedIn: Boolean(locals.family), thumb: url.searchParams.get('thumb') === '1', ifNoneMatch: request.headers.get('if-none-match') });

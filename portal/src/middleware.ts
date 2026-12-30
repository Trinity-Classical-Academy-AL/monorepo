import { defineMiddleware } from 'astro:middleware';
import { getFamily, publicDocExists, publicFileExists, publicPastDocExists, readFamilySession, sessionAccess, withDatabaseTiming } from '@tca/school';
import { originOk, rememberNext, landingAfterAuth, signInRedirect, studentPathAllowed, wantsTour } from './lib/security.ts';
import { leaveSetup } from './lib/leave-setup.ts';
import { boardAllows, boardOnly } from './lib/board-access.ts';

/**
 * Public documents open without sign-in: a written one's reader (/documents/<slug>), its previous
 * years (/documents/<slug>/v/<number>, a version once published) and an uploaded file
 * (/documents/file/<id>), GET only, and only while that document is published and Public.
 * Anything else at those paths (Families and staff, Staff only, a draft, or no such document) goes
 * to sign-in exactly as before, so a signed-out visitor learns nothing about it.
 */
async function publicDocumentPath(path: string): Promise<boolean> {
	const file = /^\/documents\/file\/([^/]+)$/.exec(path);
	if (file) return publicFileExists(decodeURIComponent(file[1]));
	const page = /^\/documents\/([^/]+)$/.exec(path);
	if (page && page[1] !== 'file') return publicDocExists(decodeURIComponent(page[1]));
	const past = /^\/documents\/([^/]+)\/v\/(\d{1,6})$/.exec(path);
	if (past && past[1] !== 'file') return publicPastDocExists(decodeURIComponent(past[1]), Number(past[2]));
	return false;
}

const OPEN = new Set(['/', '/signup', '/password', '/sent', '/verify', '/setup', '/forgot', '/reset', '/reset-expired', '/google-unavailable', '/sign-out', '/interested', '/interview', '/teach', '/health', '/classreach/ingest', '/api/feedback', '/auth/google', '/auth/google/callback']);

export const onRequest = defineMiddleware((context, next) => withDatabaseTiming(async (metrics) => {
	const started = performance.now();
	const response = import.meta.env.DEV
		? await (await import('./dev/login.ts')).withDevTools(context, () => handleRequest(context, next))
		: await handleRequest(context, next);
	secureHeaders(response);
	try {
		response.headers.append('Server-Timing', `total;dur=${(performance.now() - started).toFixed(1)}, db;dur=${metrics.duration.toFixed(1)}, queries;desc="${metrics.queries}"`);
	} catch {
		// Some responses have immutable headers (e.g. Response.redirect). Timing is best effort.
	}
	return response;
}));

/** The same headers portal/netlify.toml sets; the Node server has no CDN config to add them. */
const SECURITY_HEADERS = {
	'X-Robots-Tag': 'noindex, nofollow',
	'X-Frame-Options': 'SAMEORIGIN',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function secureHeaders(response: Response) {
	// A route that names its own frame-ancestors (the public event flyer, framed by the website) decides framing itself.
	const ownFraming = /frame-ancestors/i.test(response.headers.get('content-security-policy') ?? '');
	try {
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
			if (name === 'X-Frame-Options' && ownFraming) continue;
			if (!response.headers.has(name)) response.headers.set(name, value);
		}
	} catch {
		// Immutable headers (Response.redirect): nothing to frame or sniff.
	}
}

const handleRequest = defineMiddleware(async (context, next) => {
	// These machine endpoints authenticate their own signatures/tokens before any DB access.
	if (['/api/ingest/formaloo', '/api/ingest/netlify-forms', '/api/ingest/digest-preview'].includes(context.url.pathname)) return next();
	// The website's API: no session, called cross-origin. It checks its own origin allowlist (lib/public-cors.ts).
	if (context.url.pathname.startsWith('/api/public/')) return next();
	// The Student Handbook's short address (also trinityclassical.academy/handbook, in netlify.toml and railway/website/_redirects).
	// 302 so it can move; the reader decides who may read it.
	if (context.url.pathname.replace(/\/$/, '') === '/handbook' && context.request.method === 'GET') return context.redirect('/documents/student-handbook', 302);
	if (context.request.method === 'POST' && !originOk(context.request)) {
		return new Response('Cross-site request blocked.', { status: 403 });
	}
	const session = readFamilySession(context.request);
	context.locals.familyId = session.familyId;
	// The family and the person's access load together (one round trip); access is redone
	// only when the session has no email yet or the family was merged into another.
	const [family, early] = context.locals.familyId
		? await Promise.all([getFamily(context.locals.familyId), session.email ? sessionAccess(context.locals.familyId, session.email) : Promise.resolve(null)])
		: [null, null];
	context.locals.family = family;
	// A merged family's session continues as the family it joined.
	if (family) context.locals.familyId = family.id;
	context.locals.sessionEmail = session.email || family?.email || '';
	// Access is the signed-in person's (staff, admin, developer); the family-side role
	// (prospect or guardian) comes from the household's stage, worked out from data.
	context.locals.access = !family ? null : early && family.id === session.familyId ? early : await sessionAccess(family.id, context.locals.sessionEmail);
	if (family && context.locals.access) family.roles = context.locals.access.roles as typeof family.roles;
	context.locals.roles = (family?.roles ?? []) as typeof context.locals.roles;
	const path = context.url.pathname.replace(/\/$/, '') || '/';
	if (wantsTour(context.url.searchParams.get('next')) || ['/', '/signup', '/password', '/auth/google'].includes(path)) {
		rememberNext(context.cookies, context.url.protocol === 'https:', context.url.searchParams.get('next'));
	}
	const publicTour = path === '/tour' && context.request.method === 'GET';
	const publicDoc = !family && context.request.method === 'GET' && path.startsWith('/documents/') && await publicDocumentPath(path).catch(() => false);
	if (!family && !OPEN.has(path) && !path.startsWith('/rsvp/') && !path.startsWith('/auth/') && !publicTour && !publicDoc) {
		// Data endpoints answer 401; pages go to sign-in and come back to this exact address.
		if (path.startsWith('/api/') || path.startsWith('/admin/api/')) return Response.json({ error: 'Sign in required.' }, { status: 401 });
		return context.redirect(signInRedirect(context.url));
	}
	// A student's own sign-in opens only their pages (/s) and signing out.
	if (context.locals.access?.studentId && !studentPathAllowed(path)) return ['/verify', '/setup', '/reset'].includes(path) ? leaveSetup(new URL('/s', context.url)) : context.redirect('/s');
	if ((path === '/s' || path.startsWith('/s/')) && !context.locals.access?.studentId) return context.redirect('/no-access');
	if (family && (path === '/' || path === '/signup' || path === '/password' || path === '/setup') && context.request.method === 'GET') {
		const landing = new URL(landingAfterAuth(context.cookies, family.roles, context.locals.sessionEmail), context.url.origin);
		return path === '/setup' ? leaveSetup(landing) : context.redirect(landing.href, 303);
	}
	// Access is the role alone: which email someone signed in with doesn't matter.
	const adminSession = context.locals.roles.includes('admin');
	// Board without Admin: only the routes and actions in lib/board-access.ts (default deny). A refused
	// page is a 403 showing the no-access page (not a redirect); a refused post or data request is a plain 403.
	const boardSession = boardOnly(context.locals.roles);
	const adminPath = path === '/admin' || path.startsWith('/admin/');
	if (adminPath && boardSession) {
		const action = context.request.method === 'POST' ? await postedAction(context.request) : '';
		if (!boardAllows({ path, method: context.request.method, action, search: context.url.searchParams })) {
			if (path.startsWith('/admin/api/')) return Response.json({ error: 'You don’t have access to this.' }, { status: 403 });
			if (context.request.method !== 'GET' && context.request.method !== 'HEAD') return new Response('You don’t have access to do that.', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
			context.locals.denied = true;
			const page = await next('/no-access');
			const headers = new Headers(page.headers);
			headers.set('Cache-Control', 'private, no-cache');
			headers.set('CDN-Cache-Control', 'no-store');
			headers.set('Netlify-CDN-Cache-Control', 'no-store');
			return new Response(page.body, { status: 403, headers });
		}
	}
	// Board reaches here only for what boardAllows let through above.
	// Data requests get a plain 403; pages go to the no-access page.
	if (path.startsWith('/admin/api/') && !adminSession) return Response.json({ error: 'You don’t have access to this.' }, { status: 403 });
	if (path.startsWith('/admin') && !adminSession && !(boardSession && adminPath)) return context.redirect('/no-access');
	// People (everyone's access) and Hiring are for super admins only.
	const superOnly = ['/admin/people', '/admin/staff', '/admin/hiring'].some((root) => path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}-`));
	if (superOnly && !context.locals.roles.includes('super_admin')) return context.redirect('/no-access');
	const guardianPath = path === '/g' || path.startsWith('/g/');
	// A single form (/g/forms/<id>) is open to any family it's assigned to: applicants fill in their full application there.
	const singleForm = /^\/g\/forms\/[^/]+$/.test(path);
	if (guardianPath && !singleForm && !context.locals.roles.includes('guardian')) return context.redirect('/no-access');
	// Teachers use the Staff pages; admins can too (to oversee classes and release report cards).
	if ((path === '/staff' || path.startsWith('/staff/')) && !context.locals.roles.includes('staff') && !context.locals.roles.includes('admin')) return context.redirect('/no-access');
	if ((path === '/developer' || path.startsWith('/developer/')) && !context.locals.roles.includes('developer')) return context.redirect('/no-access');
	// Budgets, salaries and every family's balance: the Finance role only (Admin alone doesn't open it).
	// Payment-processor webhooks come from the processor, not a signed-in person; each provider verifies its own signature.
	const financeWebhook = path.startsWith('/finance/webhooks/');
	if ((path === '/finance' || path.startsWith('/finance/')) && !financeWebhook && !context.locals.roles.includes('finance')) return context.redirect('/no-access');
	// A family's own billing: guardians and prospects of that household, never a student's own sign-in.
	if ((path === '/billing' || path.startsWith('/billing/')) && context.locals.access?.studentId) return context.redirect('/no-access');
	const response = await next();
	// Session pages must never enter a shared CDN cache. no-cache (not no-store) lets a tap prefetch be reused.
	// Public documents too: who can see one can change at any time, so no CDN copy may outlive that.
	if ((family || path.startsWith('/rsvp/') || publicDoc) && response.headers.get('content-type')?.includes('text/html')) {
		try {
			response.headers.set('Cache-Control', 'private, no-cache');
			response.headers.set('CDN-Cache-Control', 'no-store');
			response.headers.set('Netlify-CDN-Cache-Control', 'no-store');
		} catch {
			// Immutable headers; the platform default (no-cache) still applies.
		}
	}
	return response;
});

/** The posted form's action field, read from a copy so the page still gets the whole body. '' when there is none or it can't be read. */
async function postedAction(request: Request): Promise<string> {
	try {
		const value = (await request.clone().formData()).get('action');
		return typeof value === 'string' ? value : '';
	} catch {
		return '';
	}
}

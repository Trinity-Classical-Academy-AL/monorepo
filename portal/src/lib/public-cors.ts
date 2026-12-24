/**
 * Who may call /api/public/* from a browser on another origin: the public website, and nothing else
 * unless PUBLIC_API_ALLOWED_ORIGINS (comma-separated) adds it. Never "*", and no credentials.
 */
type Env = Record<string, string | undefined>;

const SITE_ORIGINS = ['https://trinityclassical.academy', 'https://www.trinityclassical.academy'];
const LOCAL = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

const isDev = () => Boolean(import.meta.env?.DEV);

export function publicOrigins(env: Env = process.env): string[] {
	const configured = [env.PUBLIC_SITE_URL, env.PORTAL_ORIGIN, ...(env.PUBLIC_API_ALLOWED_ORIGINS ?? '').split(',')]
		.map((value) => value?.trim() ?? '')
		.filter((value) => /^https?:\/\//i.test(value) && URL.canParse(value))
		.map((value) => new URL(value).origin);
	return [...new Set([...SITE_ORIGINS, ...configured])];
}

export function originAllowed(origin: string, env: Env = process.env, dev = isDev()): boolean {
	return publicOrigins(env).includes(origin) || (dev && LOCAL.test(origin));
}

/** The response with its CORS headers. An origin off the list gets none, so its browser refuses the answer. */
export function withCors(request: Request, response: Response, env: Env = process.env, dev = isDev()): Response {
	const headers = new Headers(response.headers);
	const origin = request.headers.get('origin') ?? '';
	headers.append('Vary', 'Origin');
	if (origin && originAllowed(origin, env, dev)) {
		headers.set('Access-Control-Allow-Origin', origin);
		headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
		headers.set('Access-Control-Allow-Headers', 'Content-Type, Accept');
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function preflight(request: Request, env: Env = process.env, dev = isDev()): Response {
	return withCors(request, new Response(null, { status: 204 }), env, dev);
}

/** Lets the website show the event flyer in its own frame; the portal is otherwise same-origin only. */
export function frameAncestors(env: Env = process.env, dev = isDev()): string {
	return ['frame-ancestors', "'self'", ...publicOrigins(env), ...(dev ? ['http://localhost:*', 'http://127.0.0.1:*'] : [])].join(' ');
}

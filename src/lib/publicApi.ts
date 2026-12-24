/**
 * Where the public site's API lives. Unset (Netlify, `astro dev`): same origin, /api/*.
 * Set at build time (Railway, e.g. https://portal.trinityclassical.academy): the portal's /api/public/*.
 */
function cleanOrigin(value: string | undefined): string {
	return (value ?? '').trim().replace(/\/+$/, '');
}

const ORIGIN = cleanOrigin(import.meta.env?.PUBLIC_API_ORIGIN);

/** `/api/foo` as this build should call it. */
export function publicApiUrl(path: string, origin = ORIGIN): string {
	const base = cleanOrigin(origin);
	if (!base) return path;
	return `${base}/api/public/${path.replace(/^\/api\/(?:public\/)?/, '')}`;
}

export function hasExternalPublicApi(origin = ORIGIN): boolean {
	return Boolean(cleanOrigin(origin));
}

/** Where the contact and newsletter forms post JSON, or undefined while Netlify Forms takes them. */
export function publicFormEndpoint(origin = ORIGIN): string | undefined {
	return hasExternalPublicApi(origin) ? publicApiUrl('/api/forms', origin) : undefined;
}

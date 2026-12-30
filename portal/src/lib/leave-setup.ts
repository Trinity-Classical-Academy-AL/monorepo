const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * Leave /setup?token=… (or /verify, /reset) without the token. Netlify copies the request query onto a 301, 302 or 303
 * whose Location has no query of its own, so this is a page that navigates instead of a redirect.
 */
export function leaveSetup(destination: URL): Response {
	const href = escapeHtml(destination.href);
	// "<" is escaped so the address can never close the script element.
	const script = JSON.stringify(destination.href).replace(/</g, '\\u003c');
	return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${href}"><script>location.replace(${script})</script><title>Continue</title></head><body><a href="${href}">Continue</a></body></html>`, {
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'referrer-policy': 'no-referrer',
		},
	});
}

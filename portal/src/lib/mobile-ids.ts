/**
 * The layout renders each page twice (a desktop copy and a phone copy); the phone copy gets its own ids.
 * - Plain HTML: whole id/for/form attributes get "-m" (a button's form="…" must follow, or it would
 *   submit, and confirm in, the hidden desktop copy's form). data-id and data-for stay as they are.
 * - A React island (astro-island) is left to React: its ids come from useId, so the phone copy gets
 *   its own identifierPrefix (prefix="r1" → "r1m") and the ids React rendered on the server are
 *   rewritten to match, so hydration sees exactly what it would render (no mismatch, no duplicates).
 */
export function mobileIds(html: string): string {
	return html.replace(/<astro-island\b[\s\S]*?<\/astro-island>|(\s)(id|for|form)="([^"]+)"/g, (match, space, attr, value) =>
		space === undefined ? mobileIsland(match) : `${space}${attr}="${value}-m"`);
}

function mobileIsland(island: string): string {
	const prefix = /^<astro-island\b[^>]*\sprefix="([^"]+)"/.exec(island)?.[1];
	const uid = /^<astro-island\b[^>]*\suid="([^"]+)"/.exec(island)?.[1];
	let out = island;
	if (uid) out = out.replace(` uid="${uid}"`, ` uid="${uid}m"`);
	if (prefix) out = out.replace(` prefix="${prefix}"`, ` prefix="${prefix}m"`).replaceAll(`_${prefix}R_`, `_${prefix}mR_`);
	return out;
}

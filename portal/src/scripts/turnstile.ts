/**
 * Draws the Cloudflare check (components/Turnstile.astro). Rendered by hand rather than by Cloudflare's
 * page-load scan, because ClientRouter swaps pages without loading a new document.
 */
type Turnstile = {
	render(element: HTMLElement, options: { sitekey: string; size: 'flexible' }): string | undefined;
	remove(id: string): void;
	reset(id: string): void;
};
export {};
declare global { interface Window { turnstile?: Turnstile } }

const API = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const widgets = new Map<HTMLElement, string>();
let loading = false;

function draw() {
	const waiting = [...document.querySelectorAll<HTMLElement>('[data-turnstile]')].filter((element) => !widgets.has(element));
	if (!waiting.length) return;
	if (window.turnstile) {
		for (const element of waiting) {
			const id = window.turnstile.render(element, { sitekey: element.dataset.turnstile!, size: 'flexible' });
			if (id) widgets.set(element, id);
		}
	} else if (!loading) {
		loading = true;
		const script = document.createElement('script');
		script.src = API;
		script.onload = () => { loading = false; draw(); };
		// The next page visited tries again; until then the server asks for the check.
		script.onerror = () => { loading = false; script.remove(); };
		document.head.append(script);
	}
}

document.addEventListener('astro:page-load', draw);
document.addEventListener('astro:before-swap', () => {
	for (const id of widgets.values()) window.turnstile?.remove(id);
	widgets.clear();
});
// Back to a page the browser kept: its answer was already used, and each works once.
window.addEventListener('pageshow', (event) => {
	if (event.persisted) for (const id of widgets.values()) window.turnstile?.reset(id);
});
draw();

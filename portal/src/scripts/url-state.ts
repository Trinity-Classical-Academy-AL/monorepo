import type { TransitionBeforePreparationEvent } from 'astro:transitions/client';
import { isDialogKey } from '../lib/dialogs.ts';

/**
 * Links on a page are rendered for the URL the server saw. Local search and
 * client pagination then change the address bar with replaceState (`q`, `page`),
 * so a row or sheet link would drop them and reset the list. Every same-page
 * navigation (opening or closing a sheet, a dialog, a row) carries those
 * client-side changes forward, unless the link itself sets that param.
 */
let rendered = new URL(location.href);
let dialogOnly = false;
let dialogFrom: URL | undefined;

export function withClientState(target: URL, current = new URL(location.href), base = rendered): URL {
	if (target.origin !== current.origin || target.pathname !== current.pathname || base.pathname !== current.pathname) return target;
	const keys = new Set([...current.searchParams.keys(), ...base.searchParams.keys()]);
	let next: URL | undefined;
	for (const key of keys) {
		// Which sheet is open is never typed state. Back and Forward show a rendered sheet as soon as the address
		// changes, before the swap records it below; carrying its key here would undo an Escape in that moment.
		if (isDialogKey(key)) continue;
		const now = current.searchParams.get(key), then = base.searchParams.get(key);
		// Unchanged since render, or the link chose its own value: leave it.
		if (now === then || target.searchParams.get(key) !== then) continue;
		next ??= new URL(target);
		if (now === null) next.searchParams.delete(key); else next.searchParams.set(key, now);
	}
	return next ?? target;
}

document.addEventListener('astro:before-preparation', (raw) => {
	const event = raw as TransitionBeforePreparationEvent;
	dialogOnly = !!event.info?.portalDialog;
	dialogFrom = dialogOnly ? new URL(location.href) : undefined;
	if (event.formData) return;
	const next = withClientState(event.to);
	if (next !== event.to) event.to = next;
});
// Record what was rendered when the DOM is swapped, not on page-load: a superseded
// navigation can still fire page-load after Back/Forward has moved the address bar.
// An instant dialog keeps the rendered links, so only the params that navigation
// itself changed (`confirm`, `new`, …) count as rendered; never typed client state.
document.addEventListener('astro:after-swap', () => {
	const now = new URL(location.href);
	rendered = dialogOnly && dialogFrom && rendered.pathname === now.pathname ? withChanges(rendered, dialogFrom, now) : now;
	dialogOnly = false;
	dialogFrom = undefined;
});

function withChanges(base: URL, from: URL, to: URL): URL {
	const next = new URL(base);
	for (const key of new Set([...from.searchParams.keys(), ...to.searchParams.keys()])) {
		const value = to.searchParams.get(key);
		if (value === from.searchParams.get(key)) continue;
		if (value === null) next.searchParams.delete(key); else next.searchParams.set(key, value);
	}
	return next;
}

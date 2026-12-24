/** URL-owned state shared by SSR overlays and the client navigation layer. */
export function dialogMatches(current: URL, open: URL): boolean {
	return current.origin === open.origin && current.pathname === open.pathname
		&& Array.from(open.searchParams).every(([key, value]) => current.searchParams.get(key) === value);
}

export function dialogAttributes(current: URL, options: {
	openUrl: string; closeUrl: string; hidden?: boolean;
}) {
	const open = new URL(options.openUrl, current);
	// Validation can render an open sheet on a POST without its query key.
	const fallback = options.hidden === false && !dialogMatches(current, open) ? current.href : undefined;
	return {
		hidden: !(dialogMatches(current, open) || fallback),
		'data-instant-dialog-url': open.pathname + open.search,
		'data-instant-dialog-close': options.closeUrl,
		'data-dialog-fallback-url': fallback,
	};
}

export function syncDialogs(root: ParentNode, current: URL) {
	root.querySelectorAll<HTMLElement>('[data-instant-dialog-url]').forEach(node => {
		const open = new URL(node.dataset.instantDialogUrl!, current);
		const hidden = !dialogMatches(current, open) && node.dataset.dialogFallbackUrl !== current.href;
		if (node.hidden !== hidden) node.hidden = hidden;
	});
}

/**
 * Query keys that open a sheet or dialog somewhere in the portal. A URL carrying one may need
 * a dialog the page hasn't rendered (a child sheet closing back to its family's sheet), so the
 * client only treats it as already on the page when a rendered dialog matches it. Keys seen on
 * rendered dialogs join at runtime (rememberDialogKeys); unknown keys fail safe: the page asks the server.
 */
const DIALOG_KEYS = new Set(['sheet', 'day', 'event', 'slot', 'rule', 'reply', 'doc', 'student', 'submission', 'inquiry', 'family', 'child', 'enroll', 'tour', 'app',
	'dialog', 'confirm', 'cancel', 'remind', 'edit', 'other', 'staff', 'tier', 'line', 'fee', 'guardian']);
export const isDialogKey = (key: string) => DIALOG_KEYS.has(key);

/** The keys a dialog adds to the page beneath it: in its open URL, not (or not the same) in its close URL. */
function ownKeys(node: HTMLElement, current: URL): string[] {
	const open = new URL(node.dataset.instantDialogUrl!, current);
	const close = new URL(node.dataset.instantDialogClose || current.pathname, current);
	return Array.from(open.searchParams.keys()).filter((key) => open.searchParams.get(key) !== close.searchParams.get(key));
}
export function rememberDialogKeys(root: ParentNode, current: URL) {
	root.querySelectorAll<HTMLElement>('[data-instant-dialog-url]').forEach((node) => ownKeys(node, current).forEach((key) => DIALOG_KEYS.add(key)));
}

/** Whether every rendered dialog sits in the layout's overlay boxes (slot="overlay"), so swapping only those boxes swaps them all. */
export function dialogsInOverlays(root: ParentNode): boolean {
	return Array.from(root.querySelectorAll<HTMLElement>('[data-instant-dialog-url]')).every((node) => !!node.closest('[data-portal-overlays]'));
}

/** Same path and the same query, in any order. */
export function sameState(a: URL, b: URL): boolean {
	if (a.origin !== b.origin || a.pathname !== b.pathname) return false;
	const sorted = (url: URL) => Array.from(url.searchParams).map(([key, value]) => `${key}=${value}`).sort().join('&');
	return sorted(a) === sorted(b);
}

/** What the page shows beneath its open dialogs: the URL without the keys the matching dialogs add. */
export function dialogBase(root: ParentNode, current: URL): URL {
	const base = new URL(current);
	root.querySelectorAll<HTMLElement>('[data-instant-dialog-url]').forEach((node) => {
		if (dialogMatches(current, new URL(node.dataset.instantDialogUrl!, current))) ownKeys(node, current).forEach((key) => base.searchParams.delete(key));
	});
	return base;
}

/**
 * Whether going from `from` to `to` needs nothing from the server: the page beneath the dialogs
 * stays the same, and every dialog `to` asks for is already rendered. Closing a sheet, Back out
 * of one, or reopening one already rendered just shows or hides it.
 */
export function dialogLocal(root: ParentNode, from: URL, to: URL): boolean {
	if (from.origin !== to.origin || from.pathname !== to.pathname || to.hash || sameState(from, to)) return false;
	const beneath = dialogBase(root, to);
	return sameState(dialogBase(root, from), beneath) && !Array.from(beneath.searchParams.keys()).some(isDialogKey);
}

/** `to` is `from` with only dialog keys removed: closing a dialog the page rendered without a sheet registry (Ark). */
export function closesInPlace(from: URL, to: URL): boolean {
	if (from.origin !== to.origin || from.pathname !== to.pathname || to.hash || sameState(from, to)) return false;
	return Array.from(to.searchParams).every(([key, value]) => from.searchParams.get(key) === value)
		&& Array.from(from.searchParams.keys()).every((key) => to.searchParams.has(key) || isDialogKey(key));
}

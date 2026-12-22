/**
 * A document's outline or contents links ([data-sd-jump]) and ?at=<slug> (data-sd-focus) scroll to the
 * heading in their own copy of the page: the layout renders it twice, and the phone copy's ids end in -m.
 * Used by the staff page (DocPage) and the reader (DocText).
 */
const headingOf = (root: HTMLElement, slug: string) => root.querySelector<HTMLElement>(`[id="s-${CSS.escape(slug)}"], [id="s-${CSS.escape(slug)}-m"]`);

function bind(root: HTMLElement) {
	if (root.dataset.dpBound) return;
	root.dataset.dpBound = 'true';
	root.addEventListener('click', (event) => {
		const jump = (event.target as HTMLElement).closest<HTMLAnchorElement>('[data-sd-jump]');
		const target = jump && headingOf(root, jump.dataset.sdJump ?? '');
		if (jump && target) { event.preventDefault(); target.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
	});
	const focus = root.dataset.sdFocus;
	if (focus) headingOf(root, focus)?.scrollIntoView({ block: 'start' });
}

function bindAll() { document.querySelectorAll<HTMLElement>('[data-dp]').forEach(bind); }
bindAll();
document.addEventListener('astro:page-load', bindAll);

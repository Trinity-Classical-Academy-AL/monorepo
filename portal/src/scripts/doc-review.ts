import './doc-jump';
import { headingByText } from './doc-jump';
import type { DocView } from './doc-editor';

/**
 * Comments on a draft (components/pages/docs/DocPage.astro). The page is the whole document, a
 * Tiptap editor (doc-editor.ts: editable for admins, read-only for staff), loaded only on a draft. A
 * comment is anchored to a quote and which occurrence of it in the document's text (the server's
 * docPlainText rule). The same page is read, commented on and (admins) edited, so:
 * - each comment's passage is a decoration in the editor: nothing in the text, so nothing leaks into
 *   what's saved, and the passages follow the edits;
 * - the cards line up beside their passages on wide screens (the phone copy shows the rail
 *   as a side sheet the Comments button opens and × closes); on a wide screen they always show;
 * - clicking a passage activates its card and vice versa; ↑/↓ step through open ones;
 * - selecting text shows a small bar over it: Comment, and for admins bold, italic, link, heading
 *   and number first (doc-editor runs those). The server checks the quote against the saved text,
 *   so typed changes save first.
 * - a card whose passage was edited away sits beside, and jumps to, the heading it was under
 *   (data-sd-heading), keeping its original quote;
 * - your own comments' ⋯ menu: Edit (in place, Save/Cancel) and Delete (a one-line confirm).
 * The layout renders the page twice (desktop and phone shells), so everything is scoped
 * to its own [data-sd-root].
 */

function bind(root: HTMLElement, doc: DocView) {
	const phone = Boolean(root.closest('.shell-m'));
	const page = root.querySelector<HTMLElement>('[data-sd-page]')!;
	const rail = root.querySelector<HTMLElement>('[data-sd-rail]');
	const cardsBox = root.querySelector<HTMLElement>('[data-sd-cards]');
	const cards = [...root.querySelectorAll<HTMLElement>('[data-sd-thread]')];
	const composer = root.querySelector<HTMLElement>('[data-sd-composer]');
	const bar = root.querySelector<HTMLElement>('[data-sd-float]');
	const commentButton = root.querySelector<HTMLButtonElement>('[data-sd-comment]');
	const { editable } = doc;
	let composerAt = 0;
	let activeId = '';

	// 1. Highlights: each thread's passage, found the way the server finds it. Threads the rail hides
	// (resolved, under "open") are followed too, unhighlighted, so edits carry their passages along and
	// the save keeps them (doc-editor anchorsNow): showing resolved later still finds them.
	const shownIds = new Set(cards.map((card) => card.dataset.sdThread!));
	let hiddenThreads: { id: string; quote: string; occurrence: number | null; done: boolean }[] = [];
	try { hiddenThreads = (JSON.parse(root.querySelector('[data-sd-anchors]')?.textContent || '[]') as typeof hiddenThreads).filter((thread) => !shownIds.has(thread.id)); } catch { /* none */ }
	const found = doc.setThreads([
		...cards.map((card) => ({
			id: card.dataset.sdThread!, quote: card.dataset.sdQuote ?? '', occurrence: card.dataset.sdOcc ? Number(card.dataset.sdOcc) : null, done: card.dataset.sdStatus === 'resolved',
		})),
		...hiddenThreads.map((thread) => ({ ...thread, shown: false })),
	]);
	for (const card of cards) card.classList.toggle('loose', !found.has(card.dataset.sdThread!));
	const paintMine = () => doc.paint(activeId, false);

	// 2. Cards beside their passages (wide screens). Each card goes as close to its anchor as the one above allows;
	// a card whose passage is gone goes beside the heading it was under, else at the top.
	const headingFor = (card: HTMLElement) => card.dataset.sdHeading ? headingByText(root, card.dataset.sdHeading) : null;
	const anchorTop = (card: HTMLElement) => {
		if (!cardsBox) return 0;
		const top = doc.threadTop(card.dataset.sdThread ?? '') ?? headingFor(card)?.getBoundingClientRect().top ?? null;
		return top !== null ? top - cardsBox.getBoundingClientRect().top : 0;
	};
	function layout() {
		if (!rail || !cardsBox) return;
		if (phone || getComputedStyle(rail).position === 'fixed' || rail.offsetParent === null) { cardsBox.classList.remove('aligned'); return; }
		cardsBox.classList.add('aligned');
		const items = cards.map((card) => ({ card, top: anchorTop(card) }));
		if (composer && !composer.hidden) items.push({ card: composer, top: composerAt });
		const active = items.find((item) => item.card.classList.contains('on'));
		items.sort((a, b) => a.top - b.top);
		let floor = 0;
		for (const item of items) {
			item.card.style.top = `${Math.max(item.top, floor)}px`;
			floor = Math.max(item.top, floor) + item.card.offsetHeight + 10;
		}
		// Keep the active card exactly beside its passage: shift the cards above it up when there's room.
		if (active) {
			const at = items.indexOf(active);
			let ceiling = active.top;
			active.card.style.top = `${ceiling}px`;
			for (let i = at - 1; i >= 0; i -= 1) {
				const top = Math.min(parseFloat(items[i].card.style.top), ceiling - items[i].card.offsetHeight - 10);
				items[i].card.style.top = `${Math.max(0, top)}px`;
				ceiling = Math.max(0, top);
			}
			floor = active.top + active.card.offsetHeight + 10;
			for (let i = at + 1; i < items.length; i += 1) {
				const top = Math.max(items[i].top, floor);
				items[i].card.style.top = `${top}px`;
				floor = top + items[i].card.offsetHeight + 10;
			}
		}
		cardsBox.style.minHeight = `${floor}px`;
	}
	// Typing moves the passages: follow them.
	let relayout = 0;
	root.addEventListener('de:change', () => { clearTimeout(relayout); relayout = window.setTimeout(layout, 120); });

	// 3. On a wide screen the comments always show. On a phone the rail is a side sheet:
	// the Comments button opens it, × closes it.
	function setHidden(hidden: boolean) {
		if (!phone) return;
		rail?.classList.toggle('open', !hidden);
		paintMine();
		layout();
	}
	root.querySelector('[data-sd-rail-open]')?.addEventListener('click', () => setHidden(false));
	root.querySelector('[data-sd-rail-close]')?.addEventListener('click', () => setHidden(true));
	const showRail = () => setHidden(false);

	// 4. Activate: card <-> passage.
	function activate(id: string, scroll: 'card' | 'text' | 'none') {
		activeId = id;
		for (const card of cards) card.classList.toggle('on', card.dataset.sdThread === id);
		const card = cards.find((item) => item.dataset.sdThread === id);
		if (card) showRail();
		paintMine();
		layout();
		if (!card) return;
		if (scroll === 'text') {
			// Its passage is gone (edited away): go to the heading it was under.
			const heading = card.classList.contains('loose') ? headingFor(card) : null;
			if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
			else doc.scrollToThread(id);
		}
		else if (scroll === 'card') card.scrollIntoView({ behavior: 'smooth', block: phone ? 'start' : 'nearest' });
		stepLabel();
	}
	// A click on a highlighted passage (no selection made) opens its comment.
	doc.onThreadClick((id) => activate(id, 'card'));
	root.addEventListener('click', (event) => {
		const target = event.target as HTMLElement;
		const goto = target.closest<HTMLElement>('[data-sd-goto]');
		if (goto) { activate(goto.closest<HTMLElement>('[data-sd-thread]')!.dataset.sdThread!, 'text'); return; }
		const card = target.closest<HTMLElement>('[data-sd-thread]');
		if (card && !card.classList.contains('on') && !target.closest('form,button,textarea,a,details')) activate(card.dataset.sdThread!, 'text');
	});

	// Your own comment's ⋯ menu: Edit swaps its text for a box (Save/Cancel); Delete asks once, in place.
	const closeMenus = (except?: Element | null) => { for (const menu of root.querySelectorAll<HTMLDetailsElement>('[data-sd-cmenu][open]')) if (menu !== except) menu.open = false; };
	function editing(item: HTMLElement, open: boolean) {
		const form = item.querySelector<HTMLFormElement>('[data-sd-editform]');
		if (!form) return;
		const box = form.querySelector('textarea')!;
		if (!open) box.value = box.defaultValue;
		form.hidden = !open;
		if (open) {
			item.querySelector<HTMLFormElement>('[data-sd-delform]')?.setAttribute('hidden', '');
			box.style.height = 'auto'; box.style.height = `${box.scrollHeight + 2}px`;
			box.focus(); box.setSelectionRange(box.value.length, box.value.length);
		} else item.querySelector<HTMLElement>('[data-sd-cmenu] summary')?.focus();
		layout();
	}
	function deleting(item: HTMLElement, open: boolean) {
		const form = item.querySelector<HTMLFormElement>('[data-sd-delform]');
		if (!form) return;
		form.hidden = !open;
		if (open) { editing(item, false); form.querySelector<HTMLButtonElement>('button:not([type="button"])')?.focus(); }
		else item.querySelector<HTMLElement>('[data-sd-cmenu] summary')?.focus();
		layout();
	}
	root.addEventListener('click', (event) => {
		const target = event.target as HTMLElement;
		const item = target.closest<HTMLElement>('[data-sd-c]');
		const card = target.closest<HTMLElement>('[data-sd-thread]');
		closeMenus(target.closest('[data-sd-cmenu]'));
		if (!item || !card) return;
		const chosen = target.closest('[data-sd-edit],[data-sd-del]');
		if (chosen) {
			closeMenus();
			if (!card.classList.contains('on')) activate(card.dataset.sdThread!, 'none');
			if (chosen.matches('[data-sd-edit]')) editing(item, true); else deleting(item, true);
		} else if (target.closest('[data-sd-edit-cancel]')) editing(item, false);
		else if (target.closest('[data-sd-del-cancel]')) deleting(item, false);
	});
	root.addEventListener('keydown', (event) => {
		if (event.key !== 'Escape') return;
		const target = event.target as HTMLElement;
		const menu = root.querySelector<HTMLDetailsElement>('[data-sd-cmenu][open]');
		if (menu) { menu.open = false; menu.querySelector('summary')?.focus(); event.stopPropagation(); return; }
		const item = target.closest<HTMLElement>('[data-sd-c]');
		if (item && target.closest('[data-sd-editform]')) editing(item, false);
		else if (item && target.closest('[data-sd-delform]')) deleting(item, false);
	});
	// Opening the menu with the keyboard puts focus on its first item; the arrow keys move between them.
	for (const menu of root.querySelectorAll<HTMLDetailsElement>('[data-sd-cmenu]')) {
		menu.addEventListener('toggle', () => { if (menu.open && menu.matches(':focus-within')) menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus(); });
		menu.addEventListener('keydown', (event) => {
			if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
			const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
			if (!menu.open || !items.length) return;
			event.preventDefault();
			const at = items.indexOf(document.activeElement as HTMLElement);
			items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
		});
	}
	document.addEventListener('click', (event) => { if (!root.contains(event.target as Node)) closeMenus(); });

	// Previous / next open comment.
	const open = () => cards.filter((card) => card.dataset.sdStatus === 'open');
	// The rail's title becomes "2 of 5" while an open comment is active.
	const stepN = root.querySelector('[data-sd-step-n]');
	const title = stepN?.textContent ?? '';
	function stepLabel() {
		if (!stepN) return;
		const list = open(), at = list.findIndex((card) => card.classList.contains('on'));
		stepN.textContent = at >= 0 ? `${at + 1} of ${list.length}` : title;
		const total = root.querySelector<HTMLElement>('[data-sd-total]');
		if (total) { total.hidden = at >= 0; total.textContent = String(list.length); }
	}
	for (const button of root.querySelectorAll<HTMLButtonElement>('[data-sd-step]')) button.addEventListener('click', () => {
		const list = open();
		if (!list.length) return;
		const at = list.findIndex((card) => card.classList.contains('on'));
		const next = list[(at + Number(button.dataset.sdStep) + list.length) % list.length] ?? list[0];
		activate(next.dataset.sdThread!, 'text');
	});
	stepLabel();

	// 5. The bar over a selection.
	/** Where the editor's selection is on screen (null when nothing is selected). */
	const selected = (): { left: number; width: number; top: number; bottom: number } | null => {
		const { from, to, empty } = doc.editor.state.selection;
		if (empty) return null;
		const range = document.getSelection()?.rangeCount ? document.getSelection()!.getRangeAt(0) : null;
		if (range && !range.collapsed && page.contains(range.commonAncestorContainer)) return range.getBoundingClientRect();
		// The page hasn't drawn it yet (a selection made by a command): from the editor's own coordinates.
		const start = doc.editor.view.coordsAtPos(from), end = doc.editor.view.coordsAtPos(to);
		const left = start.top === end.top ? start.left : page.getBoundingClientRect().left;
		const right = start.top === end.top ? end.right : page.getBoundingClientRect().right;
		return { left, width: right - left, top: start.top, bottom: end.bottom };
	};
	// Admins get formatting in it too, over any selection; Comment shows only where a comment can go.
	function showBar() {
		if (!bar || !commentButton) return;
		// Not over the whole document (⌘A): nothing to point at.
		if (doc.editor.state.selection.toJSON().type === 'all') { bar.hidden = true; return; }
		const rect = selected();
		commentButton.hidden = !rect || !doc.passage();
		bar.hidden = !rect || (commentButton.hidden && !editable);
		if (bar.hidden || !rect) return;
		const box = root.getBoundingClientRect();
		const width = bar.offsetWidth, height = bar.offsetHeight;
		const left = Math.max(0, Math.min(rect.left + rect.width / 2 - box.left - width / 2, box.width - width));
		// Above the selection, or below it when there's no room under the sticky toolbar. On a touch screen always
		// below, clear of the selection handles: the phone's own copy/paste menu sits above.
		const touch = phone || matchMedia('(pointer: coarse)').matches;
		const above = !touch && rect.top - height - 8 > 64;
		bar.style.left = `${left}px`;
		bar.style.top = `${(above ? rect.top - height - 8 : rect.bottom + (touch ? 28 : 8)) - box.top}px`;
	}
	// It follows the editor's selection (keyboard or mouse); while a mouse is selecting it waits for the button
	// to come up. Typing collapses the selection, which hides it.
	let pointerDown = false;
	page.addEventListener('mousedown', () => { pointerDown = true; });
	document.addEventListener('mouseup', () => { if (pointerDown) { pointerDown = false; setTimeout(showBar, 0); } });
	doc.editor.on('selectionUpdate', () => { if (!selected()) { if (bar) bar.hidden = true; } else if (!pointerDown) showBar(); });
	document.addEventListener('selectionchange', () => { if (bar && !bar.hidden && !page.contains(document.getSelection()?.anchorNode ?? null)) bar.hidden = true; });
	root.addEventListener('touchend', () => setTimeout(showBar, 300));
	// Escape puts the bar away (the selection stays).
	page.addEventListener('keydown', (event) => { if (event.key === 'Escape' && bar) bar.hidden = true; });

	commentButton?.addEventListener('click', async () => {
		if (!composer || !bar) return;
		// The server checks the quote against the saved text.
		if (editable) await doc.flush();
		const info = doc.passage();
		if (!info) return;
		const set = (key: string, value: string) => { const node = composer.querySelector<HTMLElement>(`[data-sd-f="${key}"]`); if (node instanceof HTMLInputElement) node.value = value; else if (node) node.textContent = value; };
		set('quote', info.quote); set('occurrence', String(info.occurrence)); set('preview', info.quote);
		showRail();
		composerAt = info.top - (cardsBox?.getBoundingClientRect().top ?? 0);
		composer.hidden = false;
		bar.hidden = true;
		activeId = '';
		for (const card of cards) card.classList.remove('on');
		stepLabel();
		paintMine();
		layout();
		composer.querySelector('textarea')?.focus({ preventScroll: !phone });
	});
	composer?.querySelector('[data-sd-cancel]')?.addEventListener('click', () => { composer.hidden = true; layout(); });

	// Reply and comment boxes grow with their text; ⌘/Ctrl+Enter sends.
	for (const box of root.querySelectorAll<HTMLTextAreaElement>('[data-sd-grow]')) {
		const grow = () => { box.style.height = 'auto'; box.style.height = `${box.scrollHeight + 2}px`; };
		box.addEventListener('input', () => { grow(); layout(); });
		box.addEventListener('keydown', (event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && box.value.trim()) box.form?.requestSubmit(); });
	}

	paintMine();
	layout();
	window.addEventListener('resize', layout);
	document.fonts?.ready.then(layout);
	// Arriving from a new comment or a link (?thread=<id> or #t-<id>): open that thread.
	const wanted = root.dataset.sdActive || (location.hash.startsWith('#t-') ? location.hash.slice(3) : '');
	if (wanted && cards.some((card) => card.dataset.sdThread === wanted)) setTimeout(() => activate(wanted, phone ? 'none' : 'text'), 50);
}

// The editor loads only where there's a draft to show (published versions are plain HTML).
async function bindAll() {
	const roots = [...document.querySelectorAll<HTMLElement>('[data-sd-root]')].filter((root) => !root.dataset.sdBound);
	if (!roots.length) return;
	for (const root of roots) root.dataset.sdBound = 'true';
	const { mountDoc } = await import('./doc-editor');
	for (const root of roots) bind(root, mountDoc(root));
}
bindAll();
document.addEventListener('astro:page-load', bindAll);

// The header's ⋯ menu (staff/documents/[slug]): closes on a click outside it, on choosing an item, or on Escape.
document.addEventListener('click', (event) => {
	const target = event.target as Element;
	for (const menu of document.querySelectorAll<HTMLDetailsElement>('[data-doc-menu][open]')) if (!menu.contains(target) || target.closest('a')) menu.open = false;
});
document.addEventListener('keydown', (event) => {
	if (event.key !== 'Escape') return;
	for (const menu of document.querySelectorAll<HTMLDetailsElement>('[data-doc-menu][open]')) { menu.open = false; menu.querySelector('summary')?.focus(); }
});

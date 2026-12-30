/** A cancellable delay: only client navigations can start a loading state. */
export function delayedSkeleton(show: () => () => void, delay = 150) {
	let restore: (() => void) | undefined;
	const timer = setTimeout(() => { restore = show(); }, delay);
	return () => { clearTimeout(timer); restore?.(); restore = undefined; };
}

/** What a page looks like, from its path: the skeleton shown while it loads stands in for that page. */
type PageKind = 'list' | 'calendar' | 'cards' | 'doc' | 'detail' | 'form';
const PAGE_KINDS: [RegExp, PageKind][] = [
	[/^\/(admin|staff|home|board)?\/?$/, 'cards'],
	[/^\/(admin\/)?calendar\/?$|^\/events\/?$/, 'calendar'],
	[/^\/(staff\/)?documents\/[^/]+|^\/handbook/, 'doc'],
	[/^\/admin\/(families|people|applications|classes|announcements|forms)\/[^/]+\/?$|^\/staff\/(students|courses)\/[^/]+/, 'detail'],
	[/^\/(account|settings|teaching|admin\/website)\/?$|\/new\/?$/, 'form'],
];
export const pageKind = (path: string): PageKind => PAGE_KINDS.find(([test]) => test.test(path))?.[1] ?? 'list';

const bar = (width: string, height = 12, extra = '') => `<span class="skeleton-shape" style="width:${width};height:${height}px${extra}"></span>`;
const widths = ['62%', '48%', '71%', '55%', '66%', '44%', '58%', '69%'];
function bodyFor(kind: PageKind): string {
	if (kind === 'calendar') return `<div class="sk-tools">${bar('180px', 26)}<span class="grow"></span>${bar('120px', 34, ';border-radius:999px')}${bar('140px', 34, ';border-radius:999px')}</div>
		<div class="sk-panel sk-cal">${Array.from({ length: 35 }, (_, i) => `<div>${bar('14px', 10)}${i % 7 === 3 || i % 7 === 4 ? bar('80%', 14, ';margin-top:10px') : ''}</div>`).join('')}</div>`;
	if (kind === 'cards') return `<div class="sk-tiles">${Array.from({ length: 4 }, () => `<div class="sk-panel">${bar('40%', 10)}${bar('30%', 26, ';margin-top:12px')}</div>`).join('')}</div>
		<div class="sk-two">${Array.from({ length: 2 }, () => `<div class="sk-panel">${bar('35%', 14)}${widths.slice(0, 5).map((w) => bar(w, 10, ';margin-top:16px')).join('')}</div>`).join('')}</div>`;
	if (kind === 'doc') return `<div class="sk-doc"><div class="sk-outline">${widths.map((w) => bar(w, 10)).join('')}</div>
		<div class="sk-text">${bar('45%', 22)}${[...widths, ...widths].map((w, i) => bar(i % 5 === 4 ? '38%' : `${88 + (i % 3) * 4}%`, 11, i % 5 === 0 && i ? ';margin-top:18px' : '')).join('')}</div></div>`;
	if (kind === 'detail') return `<div class="sk-two sk-detail"><div class="sk-panel">${bar('30%', 14)}${widths.slice(0, 6).map((w) => `<div class="sk-kv">${bar('90px', 10)}${bar(w, 10)}</div>`).join('')}</div>
		<div class="sk-panel">${bar('40%', 14)}${widths.slice(2, 6).map((w) => bar(w, 10, ';margin-top:16px')).join('')}</div></div>`;
	if (kind === 'form') return `<div class="sk-panel sk-form">${bar('30%', 16)}${Array.from({ length: 5 }, () => `<div class="sk-field">${bar('120px', 10)}${bar('100%', 38, ';border-radius:8px')}</div>`).join('')}</div>`;
	return `<div class="sk-tools">${bar('260px', 36, ';border-radius:8px')}${bar('120px', 36, ';border-radius:999px')}${bar('140px', 36, ';border-radius:999px')}</div>
		<div class="sk-panel sk-rows">${widths.map((w, i) => `<div>${bar(`${Math.round(parseFloat(w) * .5)}%`, 12)}${bar(`${12 + (i % 3) * 4}%`, 12)}${bar('10%', 12)}</div>`).join('')}</div>`;
}

/**
 * Leaving for another page: a skeleton shaped like where we're going (pageKind), not like the page being left.
 * A sidebar or menu link's label is the new page's title, shown at once; a tab keeps the real header and tabs
 * (the content below them loads), and the clicked sidebar item turns current right away.
 */
export function showDestinationSkeleton(doc: Document, to: URL, source?: Element | null, samePage = false) {
	const undo: Array<() => void> = [];
	const navLink = source?.closest<HTMLAnchorElement>('.nav a, .mmenu a, .bnav a');
	const viaTab = samePage || !!source?.closest('.atabs, .ptabs');
	const label = navLink?.getAttribute('title') || navLink?.textContent?.trim() || '';
	if (navLink) {
		const nav = navLink.closest('.nav, .bnav');
		const was = nav ? [...nav.querySelectorAll<HTMLAnchorElement>('a.on')] : [];
		was.forEach((a) => a.classList.remove('on')); navLink.classList.add('on');
		undo.push(() => { navLink.classList.remove('on'); was.forEach((a) => a.classList.add('on')); });
	}
	const kind = pageKind(to.pathname);
	for (const scope of doc.querySelectorAll<HTMLElement>('.awrap')) {
		if (!scope.getClientRects().length) continue;
		const overlay = doc.createElement('div');
		overlay.className = `portal-skeleton sk-page sk-${kind}`;
		overlay.setAttribute('role', 'status'); overlay.setAttribute('aria-label', 'Loading'); overlay.dataset.skeleton = '';
		const head = viaTab ? [scope.querySelector<HTMLElement>(':scope > .ahead'), scope.querySelector<HTMLElement>(':scope > .atabs')].filter(Boolean) as HTMLElement[] : [];
		const top = head.length ? head.at(-1)!.getBoundingClientRect().bottom - scope.getBoundingClientRect().top : 0;
		overlay.innerHTML = `<span class="sr-only">Loading…</span>${head.length ? '' : `<div class="sk-band">${label ? `<h1 class="sk-title">${label.replace(/[<&]/g, (c) => c === '<' ? '&lt;' : '&amp;')}</h1>` : bar('180px', 28)}</div>`}<div class="sk-body">${bodyFor(kind)}</div>`;
		if (top) overlay.style.top = `${top}px`;
		const busy = scope.getAttribute('aria-busy');
		scope.setAttribute('aria-busy', 'true');
		scope.classList.add('portal-loading'); head.forEach((node) => node.classList.add('sk-keep'));
		scope.append(overlay);
		undo.push(() => {
			overlay.remove(); scope.classList.remove('portal-loading'); head.forEach((node) => node.classList.remove('sk-keep'));
			if (busy === null) scope.removeAttribute('aria-busy'); else scope.setAttribute('aria-busy', busy);
		});
	}
	return () => undo.forEach((restore) => restore());
}

/** Opening a sheet: a read sheet (a family, an event) loads as label/value rows; a form (new, edit, a child, a tour) as fields. */
export function showSheetSkeleton(doc: Document, form = false) {
	const template = doc.querySelector<HTMLTemplateElement>('[data-sheet-skeleton]');
	const nodes: Element[] = [];
	for (const shell of doc.querySelectorAll<HTMLElement>('.shell-d, .shell-m')) {
		if (!shell.getClientRects().length || !template) continue;
		const overlay = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
		const body = overlay.querySelector<HTMLElement>('.sh-b');
		if (body) body.innerHTML = `<div class="portal-skeleton sk-sheet" role="status" aria-label="Loading" data-skeleton><span class="sr-only">Loading…</span>${form
			? Array.from({ length: 4 }, () => `<div class="sk-field">${bar('110px', 10)}${bar('100%', 38, ';border-radius:8px')}</div>`).join('')
			: `${bar('70px', 9)}<div class="sk-node">${bar('14px', 14, ';border-radius:50%')}<div>${bar('55%', 12)}${bar('80%', 10, ';margin-top:8px')}</div></div>${bar('70px', 9, ';margin-top:12px')}${widths.slice(0, 5).map((w) => `<div class="sk-kv">${bar('80px', 10)}${bar(w, 10)}</div>`).join('')}${bar('70px', 9, ';margin-top:12px')}${bar('100%', 64, ';border-radius:8px')}`}</div>`;
		shell.append(overlay); nodes.push(overlay);
	}
	return () => nodes.forEach(node => node.remove());
}

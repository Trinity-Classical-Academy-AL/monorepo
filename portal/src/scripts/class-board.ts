/**
 * Classes page: place students on the Board and confirm changes to an Official year.
 *
 * - Desktop: drag a student's card to another class (or back to Unplaced).
 * - Anywhere (phones especially): tap or press Enter on a card for "Move to…".
 * - A placed student whose enrollment ended shows Remove.
 * - Planning years save at once. Official years first ask for an effective date and an
 *   optional reason (the server refuses a change without them); Cancel puts the card back.
 * - The class sheet's checkbox roster asks the same before saving roster changes to an
 *   Official year.
 * Nothing here sends email; the server logs Official changes.
 */
let dragged: HTMLElement | null = null;
let dragMoved = false;

const boardOf = (node: Element) => node.closest<HTMLElement>('[data-cls-board]');
const columnOf = (node: Element) => node.closest<HTMLElement>('[data-col]');
const nameOf = (column: HTMLElement) => column.dataset.name || 'Unplaced';
const firstName = (name: string) => name.split(' ')[0] || name;

/** Recount a column and flag it when over its (soft) capacity. */
function recount(column: HTMLElement) {
	const count = column.querySelectorAll('.cls-card').length;
	const badge = column.querySelector<HTMLElement>('[data-count]');
	if (!badge) return;
	const cap = badge.dataset.cap;
	badge.textContent = cap ? `${count}/${cap}` : String(count);
	badge.classList.toggle('over', !!cap && count > Number(cap));
	const empty = column.querySelector<HTMLElement>('.cls-col-empty');
	if (empty) empty.hidden = count > 0;
}

type Confirmed = { effectiveOn: string; reason: string } | null;
/** Ask for the effective date (and an optional reason) of a change to an Official year. */
export function askEffective(opts: { title: string; body: string; yes: string; today: string; opener?: HTMLElement | null }): Promise<Confirmed> {
	return new Promise((resolve) => {
		const overlay = document.createElement('div');
		overlay.className = 'ov ov-top confirm-ov cls-confirm';
		overlay.innerHTML = `<form class="dlg" role="alertdialog" aria-modal="true" aria-labelledby="cls-confirm-q" aria-describedby="cls-confirm-d">
			<p class="h3" id="cls-confirm-q"></p>
			<p class="mute" id="cls-confirm-d"></p>
			<div class="cls-confirm-f">
				<label class="field"><span class="lbl">Effective date</span><input class="inp" type="date" name="effectiveOn" required /></label>
				<label class="field"><span class="lbl">Reason <span class="mute">(optional)</span></span><input class="inp" name="reason" maxlength="500" placeholder="Reading level, family request…" /></label>
			</div>
			<div class="acts"><button type="button" class="btn btn-s" data-no>Cancel</button><button type="submit" class="btn btn-p" data-yes></button></div>
		</form>`;
		overlay.querySelector('#cls-confirm-q')!.textContent = opts.title;
		overlay.querySelector('#cls-confirm-d')!.textContent = opts.body;
		overlay.querySelector('[data-yes]')!.textContent = opts.yes;
		const form = overlay.querySelector('form')!;
		const date = form.elements.namedItem('effectiveOn') as HTMLInputElement;
		date.value = opts.today;
		const done = (answer: Confirmed) => {
			document.removeEventListener('keydown', onKey, true);
			overlay.remove();
			opts.opener?.focus({ preventScroll: true });
			resolve(answer);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); done(null); }
		};
		form.addEventListener('submit', (event) => {
			event.preventDefault();
			event.stopImmediatePropagation();
			if (!date.value) { date.reportValidity(); return; }
			done({ effectiveOn: date.value, reason: (form.elements.namedItem('reason') as HTMLInputElement).value.trim() });
		});
		overlay.addEventListener('click', (event) => {
			const target = event.target as Element;
			if (target === overlay || target.closest('[data-no]')) done(null);
		});
		document.addEventListener('keydown', onKey, true);
		const roots = Array.from(document.querySelectorAll<HTMLElement>('.root'));
		const root = [opts.opener?.closest<HTMLElement>('.root'), ...roots].find((node) => node && node.getClientRects().length);
		(root ?? roots[0] ?? document.body).append(overlay);
		date.focus();
	});
}

/** Move a card to a column (optimistically), then save; an Official year confirms first. */
async function move(card: HTMLElement, target: HTMLElement) {
	const board = boardOf(card);
	const from = columnOf(card);
	if (!board || !from || board.dataset.readOnly || from === target) return;
	const form = board.querySelector<HTMLFormElement>('form.cls-move')!;
	const toId = target.dataset.col ?? '';
	const name = card.dataset.name ?? '';
	const source = from;
	target.querySelector('.board-cards')!.append(card);
	card.dataset.from = toId;
	recount(source); recount(target);
	let confirmed: Confirmed = { effectiveOn: '', reason: '' };
	if (board.dataset.status === 'official') {
		confirmed = await askEffective({
			title: toId ? `Move ${firstName(name)} to ${nameOf(target)}?` : `Remove ${firstName(name)} from ${nameOf(source)}?`,
			body: `${board.dataset.year} is official, so this change is logged.`,
			yes: toId ? 'Move' : 'Remove',
			today: board.dataset.today ?? '',
			opener: card,
		});
		if (!confirmed) {
			// Put the card back where it was.
			source.querySelector('.board-cards')!.append(card);
			card.dataset.from = source.dataset.col ?? '';
			recount(source); recount(target);
			return;
		}
	}
	const set = (field: string, value: string) => { (form.elements.namedItem(field) as HTMLInputElement).value = value; };
	set('child', card.dataset.child ?? '');
	set('to', toId);
	set('from', source.dataset.col ?? '');
	set('effectiveOn', confirmed.effectiveOn);
	set('reason', confirmed.reason);
	form.requestSubmit();
}

// ---- "Move to…" for taps, clicks and the keyboard.
function closePick(board: HTMLElement | null) {
	const pick = board?.querySelector<HTMLElement>('[data-cls-pick]');
	if (pick) pick.hidden = true;
	board?.querySelectorAll('.cls-card.picking').forEach((card) => card.classList.remove('picking'));
}
function openPick(card: HTMLElement) {
	const board = boardOf(card);
	if (!board || board.dataset.readOnly) return;
	const pick = board.querySelector<HTMLElement>('[data-cls-pick]')!;
	const here = columnOf(card);
	pick.replaceChildren();
	const title = document.createElement('p');
	title.className = 'cls-pick-t';
	title.textContent = `Move ${firstName(card.dataset.name ?? '')} to…`;
	pick.append(title);
	for (const column of board.querySelectorAll<HTMLElement>('[data-col]')) {
		if (column === here) continue;
		const button = document.createElement('button');
		button.type = 'button';
		button.setAttribute('role', 'menuitem');
		button.className = 'cls-pick-i';
		button.textContent = column.dataset.col ? nameOf(column) : 'Unplaced (remove from class)';
		const count = column.querySelector<HTMLElement>('[data-count]');
		if (count && column.dataset.col) {
			const meta = document.createElement('span');
			meta.className = 'mute';
			meta.textContent = count.textContent ?? '';
			button.append(meta);
		}
		button.addEventListener('click', () => { closePick(board); void move(card, column); });
		pick.append(button);
	}
	const cancel = document.createElement('button');
	cancel.type = 'button';
	cancel.className = 'cls-pick-i cls-pick-x';
	cancel.textContent = 'Cancel';
	cancel.addEventListener('click', () => { closePick(board); card.focus(); });
	pick.append(cancel);
	closePick(board);
	card.classList.add('picking');
	pick.hidden = false;
	const box = board.getBoundingClientRect();
	const at = card.getBoundingClientRect();
	const left = Math.max(8, Math.min(at.left - box.left, box.width - pick.offsetWidth - 8));
	const below = at.bottom - box.top + 6;
	pick.style.left = `${left}px`;
	pick.style.top = `${below + pick.offsetHeight > box.height && at.top - box.top > pick.offsetHeight ? at.top - box.top - pick.offsetHeight - 6 : below}px`;
	pick.querySelector<HTMLButtonElement>('.cls-pick-i')?.focus({ preventScroll: true });
}

document.addEventListener('click', (event) => {
	const target = event.target as Element;
	const remove = target.closest<HTMLElement>('[data-cls-board] [data-remove]');
	if (remove) {
		event.preventDefault();
		const card = remove.closest<HTMLElement>('.cls-card')!;
		const unplaced = boardOf(card)!.querySelector<HTMLElement>('[data-col=""]')!;
		void move(card, unplaced);
		return;
	}
	const card = target.closest<HTMLElement>('[data-cls-board] .cls-card');
	if (card && !dragMoved) { openPick(card); return; }
	if (!target.closest('[data-cls-pick]')) document.querySelectorAll<HTMLElement>('[data-cls-board]').forEach((board) => closePick(board));
});
document.addEventListener('keydown', (event) => {
	const target = event.target as Element;
	if (event.key === 'Escape') { const pick = target.closest?.<HTMLElement>('[data-cls-pick]'); if (pick) { closePick(boardOf(pick)); return; } }
	if ((event.key === 'Enter' || event.key === ' ') && target.matches?.('[data-cls-board] .cls-card')) { event.preventDefault(); openPick(target as HTMLElement); }
});

// ---- Drag and drop (desktop).
document.addEventListener('dragstart', (event) => {
	const card = (event.target as Element).closest?.<HTMLElement>('[data-cls-board] .cls-card');
	if (!card || boardOf(card)?.dataset.readOnly) return;
	dragged = card; dragMoved = true;
	closePick(boardOf(card));
	card.classList.add('dragging');
	event.dataTransfer?.setData('text/plain', card.dataset.child ?? '');
	if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
});
document.addEventListener('dragend', () => {
	dragged?.classList.remove('dragging');
	document.querySelectorAll('.cls-col.over').forEach((column) => column.classList.remove('over'));
	dragged = null;
	setTimeout(() => { dragMoved = false; }, 0);
});
document.addEventListener('dragover', (event) => {
	if (!dragged) return;
	const column = (event.target as Element).closest?.<HTMLElement>('[data-cls-board] [data-col]');
	if (!column || boardOf(column) !== boardOf(dragged)) return;
	event.preventDefault();
	const scroller = column.closest<HTMLElement>('[data-board-scroll]');
	if (scroller) {
		const edge = scroller.getBoundingClientRect();
		if (event.clientX > edge.right - 60) scroller.scrollLeft += 18;
		else if (event.clientX < edge.left + 60) scroller.scrollLeft -= 18;
	}
	document.querySelectorAll('.cls-col.over').forEach((other) => other !== column && other.classList.remove('over'));
	column.classList.add('over');
});
document.addEventListener('drop', (event) => {
	if (!dragged) return;
	const column = (event.target as Element).closest?.<HTMLElement>('[data-cls-board] [data-col]');
	if (!column || boardOf(column) !== boardOf(dragged)) return;
	event.preventDefault();
	column.classList.remove('over');
	void move(dragged, column);
});

// ---- Selects that save on change (attendance grouping).
document.addEventListener('change', (event) => {
	const select = event.target as HTMLSelectElement;
	if (select.matches?.('select[data-autosubmit]')) select.form?.requestSubmit();
});

// ---- The class sheet: confirm roster changes to an Official year before saving.
const confirmedForms = new WeakSet<HTMLFormElement>();
window.addEventListener('submit', (event) => {
	const form = event.target;
	if (!(form instanceof HTMLFormElement) || !form.dataset.rosterConfirm || confirmedForms.has(form)) return;
	const boxes = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="students"]'));
	const added = boxes.filter((box) => box.checked && !box.dataset.was).length;
	const removed = boxes.filter((box) => !box.checked && box.dataset.was).length;
	if (!added && !removed) return;
	event.preventDefault();
	event.stopImmediatePropagation();
	const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
	const parts = [added && `add ${added} ${added === 1 ? 'student' : 'students'}`, removed && `remove ${removed}`].filter(Boolean).join(' and ');
	void askEffective({
		title: `${parts.charAt(0).toUpperCase()}${parts.slice(1)}?`,
		body: `${form.dataset.year} is official, so roster changes are logged.`,
		yes: 'Save',
		today: form.dataset.today ?? '',
		opener: submitter,
	}).then((answer) => {
		if (!answer) return;
		(form.elements.namedItem('effectiveOn') as HTMLInputElement).value = answer.effectiveOn;
		(form.elements.namedItem('reason') as HTMLInputElement).value = answer.reason;
		confirmedForms.add(form);
		try { form.requestSubmit(submitter ?? undefined); } finally { confirmedForms.delete(form); }
	});
}, true);

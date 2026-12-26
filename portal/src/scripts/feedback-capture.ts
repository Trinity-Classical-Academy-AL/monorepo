/**
 * A picture of what's on screen, drawn from the page itself (no screen-share prompt). Loaded only
 * once someone opens the feedback panel. Passwords and other secrets are blanked in the copy the
 * picture is drawn from; the page they are looking at is never touched.
 */
import { domToCanvas } from 'modern-screenshot';

const MAX_BYTES = 1.5 * 1024 * 1024;
const TIMEOUT_MS = 12_000;
const SECRET_NAME = /pass(?:word|wd|code)|secret|token|csrf|otp|one-?time|verification|\bcode\b|ssn|social-?security|card-?(?:number|num)|cvc|cvv|routing|account-?(?:number|num)|\bpin\b/i;
const SECRET_AUTOCOMPLETE = /password|one-time-code|^cc-/i;

function secretField(field: Element): boolean {
	if (field.getAttribute('type')?.toLowerCase() === 'password') return true;
	// A shown password is type="text": its autocomplete and name still say what it is.
	if (SECRET_AUTOCOMPLETE.test(field.getAttribute('autocomplete') ?? '')) return true;
	return ['name', 'id', 'aria-label'].some((attribute) => SECRET_NAME.test(field.getAttribute(attribute) ?? ''));
}

/** Runs on each cloned element: secrets out, and what was typed or ticked in (a copy keeps only attributes). */
function prepareClone(node: Node) {
	if (!(node instanceof HTMLElement)) return;
	if (node.hasAttribute('data-feedback-redact')) { node.textContent = '••••••'; return; }
	if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement)) return;
	if (secretField(node)) {
		const filled = !!(node.getAttribute('value') || node.value);
		if (node instanceof HTMLInputElement) node.type = 'text';
		else node.replaceChildren();
		node.value = '';
		node.setAttribute('value', filled ? '••••••••' : '');
		if (node instanceof HTMLTextAreaElement && filled) node.textContent = '••••••••';
		return;
	}
	// Placeholder colours aren't copied; in black they would read as something typed.
	if (!node.getAttribute('value') && node.hasAttribute('placeholder')) node.style.setProperty('color', '#8a887f', 'important');
	if (node instanceof HTMLInputElement) node.toggleAttribute('checked', node.checked);
	else if (node instanceof HTMLTextAreaElement) node.textContent = node.getAttribute('value') ?? '';
	else for (const option of node.options) option.toggleAttribute('selected', option.value === node.getAttribute('value'));
}

/** The copy draws full-width scrollbars where the page had thin or hidden ones, which would push everything over. */
function hideScrollbars(body: Node) {
	const style = document.createElement('style');
	style.textContent = '*{scrollbar-width:none!important}';
	body.appendChild(style);
}

function included(node: Node): boolean {
	if (!(node instanceof HTMLElement)) return true;
	if (node.dataset.feedbackIgnore === 'true') return false;
	if (node instanceof HTMLInputElement && node.type === 'hidden') return false;
	// The other responsive copy of the page, closed menus and dialogs: not on screen, so not worth copying.
	return node.tagName === 'OPTION' || getComputedStyle(node).display !== 'none';
}

const bytesOf = (dataUrl: string) => Math.ceil((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4);

function shrink(canvas: HTMLCanvasElement, factor: number): HTMLCanvasElement {
	const smaller = document.createElement('canvas');
	smaller.width = Math.max(1, Math.round(canvas.width * factor));
	smaller.height = Math.max(1, Math.round(canvas.height * factor));
	smaller.getContext('2d')!.drawImage(canvas, 0, 0, smaller.width, smaller.height);
	return smaller;
}

async function draw(): Promise<string> {
	let canvas = await domToCanvas(document.body, {
		width: window.innerWidth,
		height: window.innerHeight,
		scale: Math.min(window.devicePixelRatio || 1, 1.5),
		backgroundColor: getComputedStyle(document.body).backgroundColor || '#fafaf7',
		// What is on screen: the window's own scroll here, inner scrollers by restoreScrollPosition.
		style: { margin: `${-window.scrollY}px 0 0`, overflow: 'visible' },
		features: { restoreScrollPosition: true },
		filter: included,
		onCloneEachNode: prepareClone,
		onCloneNode: hideScrollbars,
		timeout: 5000,
	});
	if (!canvas.width || !canvas.height) throw new Error('The picture came out empty.');
	for (let round = 0; round < 4; round++) {
		for (const quality of [0.85, 0.65]) {
			const image = canvas.toDataURL('image/jpeg', quality);
			if (image.startsWith('data:image/jpeg') && bytesOf(image) <= MAX_BYTES) return image;
		}
		canvas = shrink(canvas, 0.7);
	}
	throw new Error('The picture was too large.');
}

/** A JPEG data URL under 1.5 MB. Rejects when the page can't be drawn, or takes too long. */
export function capturePage(): Promise<string> {
	let timer: ReturnType<typeof setTimeout>;
	const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The picture took too long.')), TIMEOUT_MS); });
	return Promise.race([draw(), late]).finally(() => clearTimeout(timer));
}

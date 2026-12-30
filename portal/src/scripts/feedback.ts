/**
 * The feedback button and panel (components/FeedbackWidget.astro). Everything is delegated from the
 * document, so client navigations add no listeners. Sending never depends on the picture: if the
 * page can't be drawn, the note goes without it.
 */
import { redactFeedbackText, sanitizeFeedbackUrl } from '@tca/school/feedback-sanitize';

type SpeechResult = { isFinal: boolean; 0: { transcript: string } };
type Recognition = {
	lang: string; continuous: boolean; interimResults: boolean;
	onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechResult> }) => void) | null;
	onerror: ((event: { error: string }) => void) | null;
	onend: (() => void) | null;
	start(): void; stop(): void; abort(): void;
};
type PageError = { message: string; source?: string; line?: number; at: string };
type FailedRequest = { method: string; url: string; status: number; at: string };

const ENDPOINT = '/api/feedback';
const LIST_MAX = 20;
const recentErrors: PageError[] = [];
const failedRequests: FailedRequest[] = [];
const speechWindow = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
const Speech = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;

let recognition: Recognition | undefined;
let voiceTranscript = '';
let sending = false;
let capturing = false;

function keep<T>(list: T[], item: T) {
	list.push(item);
	if (list.length > LIST_MAX) list.shift();
}
const now = () => new Date().toISOString();

// What went wrong on this page before they wrote in. Never throws: this runs inside the page's own errors.
window.addEventListener('error', (event) => {
	if (!event.message) return;
	keep(recentErrors, { message: redactFeedbackText(event.message, 500), source: sanitizeFeedbackUrl(event.filename || ''), line: event.lineno, at: now() });
});
window.addEventListener('unhandledrejection', (event) => {
	const reason: unknown = event.reason;
	// A page change cut short by the next one, or by turning the phone: the browser's own noise.
	if (reason instanceof DOMException && /transition was (?:skipped|aborted)/i.test(reason.message)) return;
	keep(recentErrors, { message: redactFeedbackText(`Unhandled rejection: ${reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'unknown'}`, 500), at: now() });
});

// Failed requests only: address without secrets, method and status. Never a body or a header.
const originalFetch = window.fetch;
window.fetch = async function observedFetch(...args: Parameters<typeof fetch>) {
	const [input, init] = args;
	const note = (status: number) => {
		if (capturing) return;
		try {
			const url = new URL(input instanceof Request ? input.url : String(input), location.href);
			if (url.pathname === ENDPOINT || !/^https?:$/.test(url.protocol)) return;
			keep(failedRequests, { method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase(), url: sanitizeFeedbackUrl(url.href), status, at: now() });
		} catch { /* watching must never break the request */ }
	};
	try {
		const response = await originalFetch.apply(window, args);
		if (response.status >= 400) note(response.status);
		return response;
	} catch (error) {
		// A cancelled request (a superseded navigation) is not a failure.
		if (!(error instanceof DOMException && error.name === 'AbortError')) note(0);
		throw error;
	}
};

const root = () => document.querySelector<HTMLElement>('[data-feedback]');
const part = <T extends HTMLElement>(name: string) => root()?.querySelector<T>(`[data-feedback-${name}]`) ?? null;
const isOpen = () => part('panel')?.hidden === false;

function say(message: string, error = false) {
	const status = part('status');
	if (!status) return;
	status.textContent = message;
	status.toggleAttribute('data-error', error);
}

const loadCapture = () => import('./feedback-capture.ts');

function open() {
	const panel = part('panel');
	if (!panel) return;
	part('form')!.hidden = false;
	part('done')!.hidden = true;
	part('mic')!.hidden = !Speech;
	panel.hidden = false;
	part('toggle')!.setAttribute('aria-expanded', 'true');
	part('message')!.focus({ preventScroll: true });
	// Fetched now so it is ready by the time they send; a failure is handled then.
	void loadCapture().catch(() => undefined);
}

function close(returnFocus = true) {
	const panel = part('panel');
	if (!panel || panel.hidden) return;
	stopListening();
	panel.hidden = true;
	const toggle = part('toggle')!;
	toggle.setAttribute('aria-expanded', 'false');
	if (returnFocus) toggle.focus({ preventScroll: true });
}

// --- Speaking. The browser turns speech into text; no audio is recorded or sent by the portal.
function showListening(on: boolean) {
	part('mic')?.setAttribute('aria-pressed', String(on));
	const label = part('mic-label');
	if (label) label.textContent = on ? 'Stop' : 'Speak';
}

function stopListening() {
	recognition?.stop();
	recognition = undefined;
	showListening(false);
}

function startListening() {
	if (!Speech) return;
	const session = new Speech();
	session.lang = document.documentElement.lang === 'en' ? 'en-US' : document.documentElement.lang || 'en-US';
	session.continuous = true;
	session.interimResults = true;
	session.onresult = (event) => {
		let heard = '', guess = '';
		for (let index = event.resultIndex; index < event.results.length; index++) {
			const result = event.results[index];
			if (result.isFinal) heard += ` ${result[0].transcript.trim()}`;
			else guess += result[0].transcript;
		}
		heard = heard.trim();
		const field = part<HTMLTextAreaElement>('message');
		// The last words can arrive just after Stop; not after the note has gone.
		if (heard && field && !sending && isOpen()) {
			field.value = `${field.value}${field.value && !/\s$/.test(field.value) ? ' ' : ''}${heard}`.slice(0, field.maxLength);
			voiceTranscript = `${voiceTranscript} ${heard}`.trim();
		}
		if (recognition === session) say(guess ? `Hearing: ${guess}` : 'Listening…');
	};
	session.onerror = (event) => {
		if (recognition !== session || event.error === 'aborted') return;
		stopListening();
		say(event.error === 'not-allowed' || event.error === 'service-not-allowed' ? 'The microphone is blocked in this browser. You can type instead.'
			: event.error === 'no-speech' ? 'We didn’t hear anything. Try again, or type instead.'
			: 'Speaking isn’t working right now. You can type instead.', true);
	};
	session.onend = () => {
		if (recognition !== session) return;
		recognition = undefined;
		showListening(false);
		say('');
	};
	try {
		session.start();
		recognition = session;
		showListening(true);
		say('Listening…');
	} catch {
		say('Speaking isn’t working right now. You can type instead.', true);
	}
}

// --- Sending.
function deviceSummary(): string {
	const agent = navigator.userAgent;
	const system = /iPhone|iPad|iPod/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' : /Windows/.test(agent) ? 'Windows' : /Mac OS X/.test(agent) ? 'macOS' : /CrOS/.test(agent) ? 'ChromeOS' : /Linux/.test(agent) ? 'Linux' : 'Unknown system';
	const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox|FxiOS/.test(agent) ? 'Firefox' : /Chrome|CriOS/.test(agent) ? 'Chrome' : /Safari/.test(agent) ? 'Safari' : 'Unknown browser';
	return `${browser} on ${system}, ${matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse'}`;
}

async function picture(): Promise<{ screenshotDataUrl?: string; screenshotStatus: 'captured' | 'failed'; screenshotError?: string }> {
	capturing = true;
	try {
		const { capturePage } = await loadCapture();
		return { screenshotDataUrl: await capturePage(), screenshotStatus: 'captured' };
	} catch (error) {
		return { screenshotStatus: 'failed', screenshotError: redactFeedbackText(error instanceof Error ? error.message : 'The page could not be drawn.', 300) };
	} finally {
		capturing = false;
	}
}

async function send() {
	const field = part<HTMLTextAreaElement>('message');
	const button = part<HTMLButtonElement>('send');
	if (!field || !button || sending) return;
	stopListening();
	const message = field.value.trim();
	if (!message) { say('Write what you’d like to tell us first.', true); field.focus(); return; }
	sending = true;
	// aria-disabled, not disabled: the button keeps the keyboard focus while it sends.
	button.setAttribute('aria-disabled', 'true');
	button.textContent = 'Sending…';
	field.readOnly = true;
	say('');
	// The page as it was when they pressed Send, even if they move on while it goes.
	const report = {
		message, voiceTranscript: voiceTranscript || undefined,
		pageUrl: sanitizeFeedbackUrl(location.href), pageTitle: document.title,
		metadata: {
			clientTimestamp: now(),
			viewport: { width: innerWidth, height: innerHeight },
			screen: { width: screen.width, height: screen.height },
			devicePixelRatio, userAgent: navigator.userAgent, device: deviceSummary(),
			recentErrors: [...recentErrors], failedRequests: [...failedRequests],
		},
	};
	try {
		const shot = await picture();
		const response = await originalFetch(ENDPOINT, {
			method: 'POST', credentials: 'same-origin',
			headers: { 'content-type': 'application/json', 'x-csrf-token': root()?.dataset.csrf ?? '' },
			body: JSON.stringify({ ...report, ...shot }),
		});
		const answer = await response.json().catch(() => null) as { error?: string } | null;
		if (response.ok) {
			field.value = '';
			voiceTranscript = '';
			part('form')!.hidden = true;
			part('done')!.hidden = false;
			if (isOpen()) part('thanks')!.focus({ preventScroll: true });
		} else {
			say(answer?.error || 'That didn’t send. Try again in a moment.', true);
		}
	} catch {
		say('That didn’t send. Check your connection and try again.', true);
	} finally {
		sending = false;
		button.removeAttribute('aria-disabled');
		button.textContent = 'Send';
		field.readOnly = false;
	}
}

document.addEventListener('click', (event) => {
	const target = event.target instanceof Element ? event.target.closest('[data-feedback] button') : null;
	if (!target) return;
	if (target.matches('[data-feedback-toggle]')) { if (isOpen()) close(); else open(); }
	else if (target.matches('[data-feedback-close]')) close();
	else if (target.matches('[data-feedback-mic]')) { if (recognition) { stopListening(); say(''); } else startListening(); }
	else if (target.matches('[data-feedback-send]')) void send();
});

// Capture phase, so one Escape closes this panel and not also the menu behind it. A sheet opened over the panel goes first.
document.addEventListener('keydown', (event) => {
	if (!isOpen()) return;
	const inside = !!root()?.contains(document.activeElement);
	if (event.key === 'Escape') {
		const sheetOpen = [...document.querySelectorAll<HTMLElement>('.ov')].some((node) => node.getClientRects().length > 0);
		if (!inside && sheetOpen) return;
		event.preventDefault();
		event.stopPropagation();
		close();
	} else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && document.activeElement === part('message')) {
		event.preventDefault();
		void send();
	}
}, true);

// --- Phones: scrolling down slides the button's strip away (FeedbackWidget.astro); scrolling up, or reaching either end, brings it back.
let lastScroll = scrollY;
const setAside = (on: boolean) => root()?.toggleAttribute('data-aside', on);
window.addEventListener('scroll', () => {
	const end = document.documentElement.scrollHeight - innerHeight;
	const atEnd = scrollY <= 8 || scrollY >= end - 8;
	if (!atEnd && Math.abs(scrollY - lastScroll) < 8) return;
	setAside(!atEnd && !isOpen() && scrollY > lastScroll);
	lastScroll = scrollY;
}, { passive: true });
document.addEventListener('astro:after-swap', () => { lastScroll = scrollY; setAside(false); });

// A new page stops the microphone. The note itself stays (the panel persists).
document.addEventListener('astro:before-swap', stopListening);

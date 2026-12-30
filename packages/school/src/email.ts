import { createHash, randomUUID } from 'node:crypto';
import { db, dbReady } from './db.ts';
import { isLocalDev } from './dev/local-guard.ts';
import type { StaffAlertKind } from './email-kinds.ts';
import { notifyTargets, type NotifyTarget } from './notify-address.ts';

export type EmailResult = { delivered: boolean; reason?: string };
/** A file sent with an email. With a contentId the HTML can show it in place: <img src="cid:<contentId>">. The type comes from the file name. */
export type EmailAttachment = { filename: string; content: Buffer; contentId?: string };

function fromAddress(): string {
	return process.env.EMAIL_FROM || 'Trinity Classical Academy <noreply@trinityclassical.academy>';
}

export function portalOrigin(): string {
	return (process.env.PORTAL_ORIGIN || 'https://portal.trinityclassical.academy').replace(/\/$/, '');
}

export function siteOrigin(): string {
	return (process.env.PUBLIC_SITE_URL || 'https://trinityclassical.academy').replace(/\/$/, '');
}

export function staffNotifyEmail(): string {
	return process.env.STAFF_NOTIFY_EMAIL || 'michelle.taylor@trinityclassical.academy';
}

/** Who hears about new portal feedback (feedback-notify.ts): a staff inbox, never a family's. Several may be separated by commas. */
export function feedbackNotifyEmail(): string {
	return process.env.FEEDBACK_NOTIFY_EMAIL?.trim() || 'bryant.brock@trinityclassical.academy';
}

/** Formaloo application. Updates come from Formaloo, not this app. */
export const FORMALOO_APPLY_URL = 'https://trinity-classicalalabama.formaloo.me/tqo8fo';

/**
 * Where "Request an interview" goes: Formaloo while admissions still run there,
 * the portal's own form once INTERVIEW_FORM=portal (the website's links.ts changes then too).
 */
export function interviewRequestUrl(): string {
	return process.env.INTERVIEW_FORM === 'portal' ? '/interview' : FORMALOO_APPLY_URL;
}

/** Bodies are kept for the audit log, cut to this many characters each so the table stays lean. */
export const EMAIL_BODY_CAP = 100_000;
const capBody = (value?: string) => (value ? value.slice(0, EMAIL_BODY_CAP) : null);

export type EmailLogEntry = {
	template: string; to: string; subject: string; fingerprint?: string; delivered: boolean; reason?: string;
	resendId?: string; text?: string; html?: string;
};

/**
 * Record one attempt in email_log. Logging never blocks or breaks a send: any failure is
 * written to the console only. If the audit columns can't be written (an older schema), the
 * row is still logged without them.
 */
export async function recordEmail(entry: EmailLogEntry): Promise<void> {
	try {
		await dbReady();
		const subject = entry.subject.slice(0, 300), reason = entry.reason ?? '', fingerprint = entry.fingerprint ?? '';
		try {
			await db()`insert into email_log (template, recipient, subject, fingerprint, delivered, reason, resend_id, body_text, body_html)
				values (${entry.template}, ${entry.to}, ${subject}, ${fingerprint}, ${entry.delivered}, ${reason}, ${entry.resendId || null}, ${capBody(entry.text)}, ${capBody(entry.html)})`;
		} catch (error) {
			console.error('[email] could not log the full entry; logging without the body', error);
			await db()`insert into email_log (template, recipient, subject, fingerprint, delivered, reason) values (${entry.template}, ${entry.to}, ${subject}, ${fingerprint}, ${entry.delivered}, ${reason})`;
		}
	} catch (error) { console.error('[email] could not log', error); }
}

/** The same email to the same people in the last two minutes (a double click, a retry). */
async function sentJustNow(to: string, fingerprint: string): Promise<boolean> {
	try {
		await dbReady();
		const [row] = await db()`select 1 from email_log where recipient = ${to} and fingerprint = ${fingerprint} and delivered and at > now() - interval '2 minutes' limit 1`;
		return !!row;
	} catch { return false; }
}

/**
 * Send one email through Resend and log it. `template` names what this email is (a catalog key
 * or a key from email-kinds.ts) so the audit log can label and count it; it is required.
 */
export async function sendEmail(input: { to: string; subject: string; text: string; html?: string; replyTo?: string; template: string; signal?: AbortSignal; attachments?: EmailAttachment[] }): Promise<EmailResult> {
	const fingerprint = createHash('sha256').update(`${input.subject}\n${input.text}`).digest('hex').slice(0, 32);
	if (!input.template) console.warn('[email] sendEmail called without a template key', input.subject);
	const { resendId, ...result } = await deliver(input, fingerprint);
	await recordEmail({ template: input.template ?? '', to: input.to, subject: input.subject, fingerprint, delivered: result.delivered, reason: result.reason, resendId, text: input.text, html: input.html });
	return result;
}

/** Resend's message id from a 2xx response body ({ id }); '' when it can't be read. */
async function resendMessageId(response: Response): Promise<string> {
	try {
		const body = JSON.parse(await response.text()) as { id?: unknown };
		return typeof body?.id === 'string' ? body.id.slice(0, 200) : '';
	} catch { return ''; }
}

/**
 * Resend allows about 2 requests a second per account. Every send through deliver() waits its
 * turn so a loop over many recipients is paced (process-wide, per server instance), and a 429 or
 * 5xx is retried a few times with backoff before it counts as rejected. Every wait is bounded so a
 * request handler stays well inside Netlify's 20 s limit: a send waits at most the pacing deadline
 * for its turn (past that it goes at once; the 429 retry still covers it), and no retry starts
 * later than the retry deadline after the send began. Each send carries one Idempotency-Key on
 * every attempt, so Resend drops a retry of a message it already accepted. A caller may pass an
 * AbortSignal: once it fires, no attempt that has not started yet is made. Tests shorten the waits
 * with the env vars below.
 */
const RESEND_RETRIES = 3;
const timing = (name: string, fallback: number): number => {
	const value = Number(process.env[name]);
	return process.env[name] !== undefined && process.env[name] !== '' && Number.isFinite(value) && value >= 0 ? value : fallback;
};
/** Minimum gap between Resend request starts. */
const resendSpacingMs = () => timing('RESEND_MIN_INTERVAL_MS', 500);
/** Longest a send waits for its pacing turn; a later slot sends at once instead of queueing. */
const resendPacingMaxWaitMs = () => timing('RESEND_PACING_MAX_WAIT_MS', 6000);
/** First retry backoff; doubles each retry. */
const resendBackoffMs = () => timing('RESEND_RETRY_BASE_MS', 500);
/** Most a single send may spend waiting to retry, in total. */
const resendRetryBudgetMs = () => timing('RESEND_RETRY_MAX_WAIT_MS', 2000);
/** No retry attempt starts later than this after the send began. */
const resendRetryDeadlineMs = () => timing('RESEND_RETRY_DEADLINE_MS', 8000);

/** Sleep; ends early (false) when the signal fires. */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = () => { clearTimeout(timer); resolve(false); };
		const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true); }, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}
let nextResendSlot = 0;

/**
 * Wait until this request may start, keeping starts at least the spacing apart. A slot further out
 * than maxWait is not taken: the request goes now and leaves the queue as it was. Resolves false
 * when the signal fired while waiting (the request must not be made).
 */
async function resendTurn(maxWait: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return false;
	const spacing = resendSpacingMs();
	if (spacing <= 0) return true;
	const now = Date.now();
	const slot = Math.max(now, nextResendSlot);
	if (slot - now > maxWait) return true;
	nextResendSlot = slot + spacing;
	if (slot > now && !(await sleep(slot - now, signal))) return false;
	return !signal?.aborted;
}

/** Milliseconds a Retry-After header asks for (seconds or an HTTP date); null when absent or unreadable. */
function retryAfterMs(response: Response): number | null {
	const header = response.headers.get('retry-after');
	if (!header) return null;
	const seconds = Number(header);
	if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
	const date = Date.parse(header);
	return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

const retryable = (status: number) => status === 429 || status >= 500;

/**
 * POST to Resend, paced, retrying 429/5xx up to RESEND_RETRIES times within the wait budget and
 * before the retry deadline. Null when the signal fired before an attempt started (nothing sent by
 * that attempt; an earlier one only ever got a retryable answer).
 */
async function postWithRetry(post: () => Promise<Response>, signal?: AbortSignal): Promise<Response | null> {
	const began = Date.now();
	const deadline = began + resendRetryDeadlineMs();
	let waited = 0;
	for (let attempt = 0; ; attempt++) {
		// A retry may not wait for its turn past the deadline: it goes at once instead.
		const maxWait = attempt === 0 ? resendPacingMaxWaitMs() : Math.min(resendPacingMaxWaitMs(), Math.max(0, deadline - Date.now()));
		if (!(await resendTurn(maxWait, signal))) return null;
		const response = await post();
		if (response.ok || !retryable(response.status) || attempt >= RESEND_RETRIES) return response;
		const wait = retryAfterMs(response) ?? resendBackoffMs() * 2 ** attempt;
		if (waited + wait > resendRetryBudgetMs() || Date.now() + wait > deadline) return response;
		console.warn('[email] Resend answered', response.status, `; retrying in ${wait} ms (retry ${attempt + 1} of ${RESEND_RETRIES})`);
		await response.body?.cancel().catch(() => {});
		waited += wait;
		if (wait > 0 && !(await sleep(wait, signal))) return null;
	}
}

async function deliver(input: { to: string; subject: string; text: string; html?: string; replyTo?: string; signal?: AbortSignal; attachments?: EmailAttachment[] }, fingerprint: string): Promise<EmailResult & { resendId?: string }> {
	if (!input.to.trim()) return { delivered: false, reason: 'no-recipient' };
	if (await sentJustNow(input.to, fingerprint)) return { delivered: false, reason: 'duplicate' };
	if (isLocalDev()) {
		console.info(`[dev email] ${JSON.stringify({ to: input.to, subject: input.subject })}`);
		return { delivered: false, reason: 'dev-local' };
	}
	const key = process.env.RESEND_API_KEY ?? '';
	if (!key) {
		console.info(`[email] RESEND_API_KEY is not set. Not sent.\nTo: ${input.to}\nSubject: ${input.subject}\n${input.text}`);
		return { delivered: false, reason: 'resend-not-configured' };
	}
	const body = JSON.stringify({
		from: fromAddress(),
		// One message to everyone a family routes it to ("a@x, b@y").
		to: input.to.split(',').map((address) => address.trim()).filter(Boolean),
		subject: input.subject,
		text: input.text,
		...(input.html ? { html: input.html } : {}),
		...(input.replyTo ? { reply_to: input.replyTo } : {}),
		...(input.attachments?.length ? { attachments: input.attachments.map((file) => ({ filename: file.filename, content: file.content.toString('base64'), ...(file.contentId ? { content_id: file.contentId } : {}) })) } : {}),
	});
	// One key for this send, the same on every retry, so Resend never delivers it twice.
	const idempotencyKey = randomUUID();
	const post = () => fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			authorization: `Bearer ${key}`,
			'content-type': 'application/json',
			'Idempotency-Key': idempotencyKey,
		},
		body,
	});
	const response = await postWithRetry(post, input.signal);
	if (!response) {
		console.warn('[email] the caller gave up before the next attempt started; not sent again', input.subject);
		return { delivered: false, reason: 'aborted' };
	}
	if (!response.ok) {
		const detail = await response.text();
		console.error('[email] Resend rejected the message', response.status, detail.slice(0, 500));
		return { delivered: false, reason: 'resend-rejected' };
	}
	const resendId = await resendMessageId(response);
	return resendId ? { delivered: true, resendId } : { delivered: true };
}

/**
 * Alert school staff: STAFF_NOTIFY_EMAIL and every admin person, one copy each at the address
 * they chose for notifications (notify-address.ts). `except` drops people who already got the
 * family's own copy of this news (a staff member booking or cancelling their own tour gets one
 * email, not two): if any of a person's addresses is in `except`, that person gets no alert.
 */
export async function notifyStaff(subject: string, text: string, options: { kind: StaffAlertKind; except?: string[] }): Promise<EmailResult> {
	const office = staffNotifyEmail().toLowerCase();
	let targets: NotifyTarget[] = [{ to: office, personId: null, addresses: [office] }];
	try {
		await dbReady();
		// Admins are people (their own sign-in email's roles), never a household's legacy families.roles.
		const admins = await db()`select lower(email) as email from family_emails where 'admin' = any(roles) and child_id is null`;
		targets = await notifyTargets([office, ...admins.map((row) => String(row.email))]);
	} catch (error) {
		console.error('[email] Could not read admin alert addresses', error);
	}
	const except = new Set((options?.except ?? []).flatMap((address) => address.split(',')).map((email) => email.trim().toLowerCase()).filter(Boolean));
	let result: EmailResult = { delivered: false };
	for (const target of targets) {
		if (except.has(target.to) || target.addresses.some((address) => except.has(address))) continue;
		result = await sendEmail({ to: target.to, subject, text, template: options?.kind ?? '' });
	}
	const webhook = process.env.SCHOOL_NOTIFY_WEBHOOK_URL;
	if (webhook && isLocalDev()) {
		console.info(`[dev webhook] ${JSON.stringify({ to: 'school notify webhook', subject })}`);
	} else if (webhook) {
		try {
			const headers: Record<string, string> = { 'content-type': 'application/json' };
			if (process.env.SCHOOL_NOTIFY_WEBHOOK_TOKEN) headers.authorization = `Bearer ${process.env.SCHOOL_NOTIFY_WEBHOOK_TOKEN}`;
			await fetch(webhook, {
				method: 'POST',
				headers,
				body: JSON.stringify({ type: subject, text, data: { subject, text } }),
				signal: AbortSignal.timeout(5000),
			});
		} catch (error) {
			console.error('[email] SCHOOL_NOTIFY_WEBHOOK_URL failed', error);
		}
	}
	return result;
}

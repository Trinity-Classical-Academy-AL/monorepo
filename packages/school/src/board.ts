import { randomUUID } from 'node:crypto';
import { db, dbReady } from './db.ts';
import { claimedSql, selfStartedSql } from './account-origin.ts';
import { portalOrigin, sendEmail } from './email.ts';
import { isLocalDev } from './dev/local-guard.ts';
import { grantAccess, personEmails, PERSON_ROLES, type PersonRole } from './access.ts';
import { addDays, chicagoToday, formatChicago, formatLongDate } from './time.ts';
import { incomingDetailsText, object } from './incoming/model.ts';
import { inquiryDetailsText } from './interview.ts';

/**
 * The board's weekly on-call rotation and its emails. Every board email is written to
 * board_outbox (a log admins read at /admin/board/outbox) and sent, at most once, by
 * deliverOutbox, only to a board member, only in production. Weeks start Monday 00:00
 * America/Chicago. See docs/board-rotation-design.md.
 */

/** roles: the person's access on their board email, in PERSON_ROLES order (shown as chips on Board members). */
export type BoardMember = { id: string; email: string; name: string; roles: PersonRole[]; admin: boolean; superAdmin: boolean; board: boolean; hasAccount: boolean };
export type BoardWeek = { weekStart: string; member: BoardMember | null; override: boolean };
export type OutboxEmail = { id: string; createdAt: string; kind: string; toEmail: string; toName: string; subject: string; body: string; relatedId: string; status: string; error: string; sentAt: string };
type Rotation = { order: string[]; anchor: string };

const ROTATION_KEY = 'board_rotation';
const uuid = (value: string) => /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);
const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value || '');

/** The Monday (America/Chicago) of the week holding `now`, as YYYY-MM-DD. */
export function weekStartOf(now = new Date()): string {
	const today = chicagoToday(now);
	const [y, m, d] = today.split('-').map(Number);
	const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
	return addDays(today, -((weekday + 6) % 7));
}

/** Who is on call the week starting `weekStart`: an override, else order[weeks since anchor mod n]. Pure. */
export function onCallFor<T extends { id: string }>(weekStart: string, rotation: Rotation, members: T[], overrides: Map<string, string>): { member: T | null; override: boolean } {
	const byId = new Map(members.map((member) => [member.id, member]));
	const swapped = overrides.get(weekStart);
	if (swapped && byId.has(swapped)) return { member: byId.get(swapped)!, override: true };
	const order = rotation.order.filter((id) => byId.has(id));
	if (!order.length || !rotation.anchor) return { member: null, override: false };
	const weeks = Math.round((Date.parse(`${weekStart}T00:00:00Z`) - Date.parse(`${rotation.anchor}T00:00:00Z`)) / (7 * 86400000));
	return { member: byId.get(order[((weeks % order.length) + order.length) % order.length])!, override: false };
}

export async function listBoardMembers(): Promise<BoardMember[]> {
	await dbReady();
	const rows = await db()`
		select b.id, b.email, b.name, e.roles, e.email is not null as has_account
		from board_members b left join family_emails e on e.email = b.email and e.child_id is null
		order by lower(coalesce(nullif(b.name, ''), b.email))`;
	return rows.map((row) => {
		const held = new Set(Array.isArray(row.roles) ? row.roles.map(String) : []);
		const roles = PERSON_ROLES.map((item) => item.value).filter((role) => held.has(role));
		return { id: String(row.id), email: String(row.email), name: String(row.name), roles, admin: held.has('admin'), superAdmin: held.has('super_admin'), board: held.has('board'), hasAccount: Boolean(row.has_account) };
	});
}

async function readRotation(): Promise<Rotation> {
	const [row] = await db()`select value from settings where key = ${ROTATION_KEY}`;
	const value = object(row?.value);
	return { order: Array.isArray(value.order) ? value.order.map(String) : [], anchor: typeof value.anchor === 'string' ? value.anchor : '' };
}

async function readOverrides(): Promise<Map<string, string>> {
	const rows = await db()`select week_start, member_id from board_oncall_overrides where week_start >= ${addDays(weekStartOf(), -7)}`;
	return new Map(rows.map((row) => [String(row.week_start), String(row.member_id)]));
}

/** The rotation order (members in it), everyone else on the board, and the next `weeks` weeks from this one. */
export async function boardSchedule(weeks = 8, now = new Date()) {
	await dbReady();
	const [members, rotation, overrides] = await Promise.all([listBoardMembers(), readRotation(), readOverrides()]);
	const byId = new Map(members.map((member) => [member.id, member]));
	const order = rotation.order.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
	const start = weekStartOf(now);
	const upcoming: BoardWeek[] = Array.from({ length: weeks }, (_, index) => {
		const weekStart = addDays(start, index * 7);
		return { weekStart, ...onCallFor(weekStart, rotation, members, overrides) };
	});
	return { members, order, outside: members.filter((member) => !order.includes(member)), upcoming, current: upcoming[0], next: upcoming[1] };
}

/** Save the rotation order; the first person is on call this week, then down the list. */
export async function saveRotationOrder(ids: string[], now = new Date()): Promise<void> {
	await dbReady();
	const known = new Set((await db()`select id from board_members`).map((row) => String(row.id)));
	const order = [...new Set(ids.filter((id) => known.has(id)))];
	const value = { order, anchor: weekStartOf(now) };
	await db()`insert into settings (key, value) values (${ROTATION_KEY}, ${db().json(value)}) on conflict (key) do update set value = excluded.value`;
}

/** One week's swap (memberId '' clears it). */
export async function setOnCallOverride(input: { weekStart: string; memberId: string; by: string }): Promise<{ ok: true } | { ok: false; error: string }> {
	await dbReady();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(input.weekStart) || weekStartOf(new Date(`${input.weekStart}T12:00:00Z`)) !== input.weekStart) return { ok: false, error: 'Pick a week that starts on a Monday.' };
	if (!input.memberId) { await db()`delete from board_oncall_overrides where week_start = ${input.weekStart}`; return { ok: true }; }
	if (!uuid(input.memberId)) return { ok: false, error: 'Pick a board member.' };
	const [found] = await db()`select 1 from board_members where id = ${input.memberId}`;
	if (!found) return { ok: false, error: 'That board member is gone. Reload and try again.' };
	await db()`insert into board_oncall_overrides (week_start, member_id, set_by) values (${input.weekStart}, ${input.memberId}, ${input.by.slice(0, 254)})
		on conflict (week_start) do update set member_id = excluded.member_id, set_by = excluded.set_by, set_at = now()`;
	return { ok: true };
}

/** The person on call right now (null when no rotation is set). */
export async function currentOnCall(now = new Date()): Promise<BoardMember | null> {
	return (await boardSchedule(1, now)).current.member;
}

// ---- Outbox: the log of every board email, and the one place that sends them ----

type Env = Record<string, string | undefined>;
type Send = typeof sendEmail;
/** Test seam and scheduler options: the clock, the environment and the email transport. */
export type BoardSendOptions = { now?: Date; env?: Env; send?: Send; timeoutMs?: number };

/** A send that takes longer than this is recorded as failed so ingest and the forms never hang on Resend. */
const SEND_TIMEOUT_MS = 10_000;

const TEMPLATES: Record<string, 'board.oncall-interview' | 'board.daily-summary' | 'board.invite'> = {
	'oncall-interview': 'board.oncall-interview', 'daily-summary': 'board.daily-summary', 'board-invite': 'board.invite',
};

/**
 * Why a board email may not really go out here, or '' when it may: the BOARD_EMAILS=off kill switch,
 * local dev, no Resend key, or not production (deploy previews). Production is marked the same way the
 * Formaloo ingest marks it: CONTEXT=production or INCOMING_PRODUCTION=yes (scoped to production only).
 */
export function boardSendBlocked(env: Env = process.env): string {
	if (/^(off|false|0|no)$/i.test((env.BOARD_EMAILS ?? '').trim())) return 'BOARD_EMAILS=off';
	if (isLocalDev(env) || env.DEV_LOCAL === '1') return 'local';
	if (!env.RESEND_API_KEY) return 'no RESEND_API_KEY';
	if (env.CONTEXT !== 'production' && env.INCOMING_PRODUCTION !== 'yes') return 'not production';
	return '';
}

const oneLine = (value: string, max = 200) => value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, max);

async function saveOutbox(input: { kind: string; dedupeKey: string; toEmail: string; toName: string; subject: string; body: string; relatedId?: string; status?: string; error?: string; replace?: boolean }): Promise<{ saved: boolean; id: string }> {
	await dbReady();
	const id = randomUUID(), status = input.status ?? 'queued', error = input.error ?? '', subject = oneLine(input.subject);
	const rows = input.replace
		? await db()`insert into board_outbox (id, kind, dedupe_key, to_email, to_name, subject, body_text, related_id, status, error) values (${id}, ${input.kind}, ${input.dedupeKey}, ${input.toEmail}, ${input.toName}, ${subject}, ${input.body}, ${input.relatedId ?? ''}, ${status}, ${error})
			on conflict (dedupe_key) do update set to_email = excluded.to_email, to_name = excluded.to_name, subject = excluded.subject, body_text = excluded.body_text, created_at = now()
			where board_outbox.status = 'preview' returning id`
		: await db()`insert into board_outbox (id, kind, dedupe_key, to_email, to_name, subject, body_text, related_id, status, error) values (${id}, ${input.kind}, ${input.dedupeKey}, ${input.toEmail}, ${input.toName}, ${subject}, ${input.body}, ${input.relatedId ?? ''}, ${status}, ${error})
			on conflict (dedupe_key) do nothing returning id`;
	if (!rows.length) return { saved: false, id: '' };
	return { saved: true, id: String(rows[0].id) };
}

/** Resend's id for the email just logged (sendEmail keeps it in email_log); '' when it can't be read. */
async function resendIdFor(to: string, subject: string): Promise<string> {
	try {
		const [row] = await db()`select resend_id from email_log where recipient = ${to} and subject = ${subject.slice(0, 300)} and delivered and at > now() - interval '5 minutes' order by at desc limit 1`;
		return String(row?.resend_id ?? '');
	} catch { return ''; }
}

async function finish(id: string, status: string, fields: { error?: string; providerId?: string } = {}): Promise<string> {
	await db()`update board_outbox set status = ${status}, error = ${(fields.error ?? '').slice(0, 500)}, provider_id = ${fields.providerId ?? ''},
		sent_at = ${status === 'sent' ? new Date() : null} where id = ${id}`;
	return status;
}

/**
 * Send one queued outbox row, at most once, and record what happened. The only function that sends a
 * board email. It claims the row first (queued -> sending in one update), so a webhook retry, the
 * catch-up sync or two scheduler instances can never send the same row twice. The recipient must be a
 * single address on board_members, else it is refused: no family, guardian or inquirer is ever emailed.
 * Never throws; returns the row's final status.
 */
export async function deliverOutbox(id: string, options: BoardSendOptions = {}): Promise<string> {
	try {
		if (!uuid(id)) return 'missing';
		await dbReady();
		const [row] = await db()`update board_outbox set status = 'sending', claimed_at = now() where id = ${id} and status = 'queued' returning *`;
		if (!row) return 'already-claimed';
		const to = String(row.to_email).trim().toLowerCase();
		if (!to) return await finish(id, 'skipped', { error: 'no one on call' });
		const [member] = /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(to) ? await db()`select 1 from board_members where email = ${to}` : [];
		if (!member) {
			console.error('[board] refused to email a non-board address', id);
			return await finish(id, 'skipped', { error: 'refused: recipient is not a board member' });
		}
		const env = options.env ?? process.env;
		const blocked = boardSendBlocked(env);
		if (blocked) {
			console.info(`[board outbox] logged, not sent (${blocked}) ${JSON.stringify({ to, subject: row.subject })}`);
			return await finish(id, 'logged', { error: blocked });
		}
		let result: Awaited<ReturnType<Send>>;
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Aborted on timeout so a send still waiting for its Resend turn is dropped, not sent after 'failed' is recorded.
		const abort = new AbortController();
		try {
			const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error('send timed out; may or may not have been delivered')); }, options.timeoutMs ?? SEND_TIMEOUT_MS); });
			result = await Promise.race([(options.send ?? sendEmail)({ to, subject: String(row.subject), text: String(row.body_text), template: TEMPLATES[String(row.kind)] ?? 'board.oncall-interview', signal: abort.signal }), timeout]);
		} catch (error) {
			console.error('[board] send failed; recorded.', id, error);
			return await finish(id, 'failed', { error: error instanceof Error ? error.message : String(error) });
		} finally { clearTimeout(timer); }
		if (!result.delivered) return await finish(id, 'failed', { error: result.reason || 'not delivered' });
		// Sent: if recording that fails, the outer catch returns 'error' and the row stays 'sending' (never resent).
		return await finish(id, 'sent', { providerId: await resendIdFor(to, String(row.subject)) });
	} catch (error) {
		console.error('[board] outbox delivery could not run.', id, error);
		return 'error';
	}
}

/**
 * Clean up after crashes (run by the board-daily-summary function on each invocation):
 * - queued rows 5 minutes to 2 days old (the process died between saving and sending): send them now;
 *   deliverOutbox's claim still guarantees at most one send.
 * - queued rows older than 2 days: skipped as expired (a "call today" email that late helps no one).
 * - rows stuck in 'sending' over 10 minutes (killed mid-send): marked failed, never resent, since
 *   Resend may already have delivered them.
 */
export async function sweepBoardOutbox(options: BoardSendOptions = {}): Promise<{ sent: number; interrupted: number; expired: number }> {
	await dbReady();
	const interrupted = await db()`update board_outbox set status = 'failed', error = 'interrupted during send; may or may not have been delivered'
		where status = 'sending' and claimed_at < now() - interval '10 minutes' returning id`;
	const expired = await db()`update board_outbox set status = 'skipped', error = 'expired before it could be sent'
		where status = 'queued' and created_at < now() - interval '2 days' returning id`;
	const due = await db()`select id from board_outbox where status = 'queued' and created_at < now() - interval '5 minutes' order by created_at limit 10`;
	let sent = 0;
	for (const row of due) if (await deliverOutbox(String(row.id), options) === 'sent') sent++;
	return { sent, interrupted: interrupted.length, expired: expired.length };
}

export async function listOutbox(limit = 100): Promise<OutboxEmail[]> {
	await dbReady();
	const rows = await db()`select * from board_outbox order by created_at desc, id limit ${limit}`;
	return rows.map((row) => ({ id: String(row.id), createdAt: iso(row.created_at), kind: String(row.kind), toEmail: String(row.to_email), toName: String(row.to_name), subject: String(row.subject), body: String(row.body_text), relatedId: String(row.related_id), status: String(row.status), error: String(row.error ?? ''), sentAt: row.sent_at ? iso(row.sent_at) : '' }));
}

const firstName = (member: { name: string; email: string }) => (member.name.trim().split(/\s+/)[0] || member.email);
const isNew = (status: string) => status === 'new';

/**
 * Email the on-call board member about one new interview request. Called right after an interview
 * request is saved, from every entry point. One request, one email: the outbox key is the inquiry id.
 * Old, prior-year, already-handled and current-family rows are skipped; with no one on call the row is
 * recorded as skipped and nothing is sent.
 */
export async function notifyOnCallOfInterview(inquiryId: string, options: BoardSendOptions = {}): Promise<{ saved: boolean; reason?: string; status?: string }> {
	const now = options.now ?? new Date();
	if (!uuid(inquiryId)) return { saved: false, reason: 'bad-id' };
	await dbReady();
	const [row] = await db()`select * from inquiries where id = ${inquiryId}`;
	if (!row) return { saved: false, reason: 'missing' };
	if (row.contact_type !== 'interview' && !['interview', 'formaloo_interview'].includes(row.source)) return { saved: false, reason: 'not-interview' };
	if (row.prior_year || row.already_family || !isNew(String(row.status))) return { saved: false, reason: 'not-new' };
	if (now.getTime() - Date.parse(iso(row.created_at)) > 7 * 86400000) return { saved: false, reason: 'old' };
	const member = await currentOnCall(now);
	const details = object(row.details);
	const asked = (row.external_source ? incomingDetailsText(details) : inquiryDetailsText(details as never)).trim();
	const name = oneLine(String(row.name || row.email), 120);
	const subject = `Call today: ${name} requested an interview`;
	const body = [
		`Hi ${member ? firstName(member) : 'there'},`,
		'',
		member ? `You’re the on-call board member this week (week of ${formatLongDate(weekStartOf(now))}). A family just requested an interview.`
			: 'No board member is on call this week, so this was not sent. Set the rotation at /admin/board.',
		'',
		`Family: ${name}`,
		`Asked for: An interview${row.external_source === 'formaloo' ? ' (Formaloo “Request an Interview” form)' : ' (portal interview form)'}`,
		...(asked ? asked.split('\n').map((line) => `  ${line}`) : []),
		...(row.message ? [`Message: ${row.message}`] : []),
		`Email: ${row.email || '—'}`,
		`Phone: ${row.phone || '—'}`,
		`Received: ${formatChicago(iso(row.created_at))}`,
		'',
		`Their record: ${portalOrigin()}/admin/families?family=${row.id}`,
		'',
		'Please call them today, then click Contacted on their record so the rest of the board knows.',
	].join('\n');
	const saved = await saveOutbox({ kind: 'oncall-interview', dedupeKey: `oncall-interview:${row.id}`, toEmail: member?.email ?? '', toName: member?.name ?? '', subject, body, relatedId: String(row.id),
		...(member ? {} : { status: 'skipped', error: 'no one on call' }) });
	if (!saved.saved) return { saved: false, reason: 'duplicate' };
	return { saved: true, status: member ? await deliverOutbox(saved.id, options) : 'skipped' };
}

/** Never let a board email break saving a family's request. */
export async function notifyOnCallSafely(inquiryId: string): Promise<void> {
	try { await notifyOnCallOfInterview(inquiryId); }
	catch (error) { console.error('[board] on-call email could not be composed; request saved.', inquiryId, error); }
}

const LABELS: Record<string, string> = { interview: 'Interview request', inquiry: 'Inquiry', visit: 'Visit request', teaching: 'Teaching inquiry', newsletter: 'Newsletter sign-up', other: 'Other inquiry' };

/** The last 24 hours of interest, as the on-call member's short daily summary. */
export async function composeBoardDailySummary(now = new Date()): Promise<{ subject: string; body: string; toEmail: string; toName: string; count: number }> {
	await dbReady();
	const since = new Date(now.getTime() - 86400000), until = now;
	const [inquiries, signups, accounts, tours, member] = await Promise.all([
		db()`select id, name, email, phone, contact_type, source, created_at from inquiries where created_at > ${since} and created_at <= ${until} and not prior_year and not already_family order by created_at`,
		db()`select email, source, created_at from updates_list where created_at > ${since} and created_at <= ${until} order by created_at`,
		// An account someone started themselves is news once its setup is finished (then, not when it was started); until then it may be a bot.
		db()`select f.id, f.name, f.email, n.at from families f
			cross join lateral (select case when not ${selfStartedSql()} then f.created_at when ${claimedSql()} then
				coalesce(least(f.email_verified_at, (select min(e.verified_at) from family_emails e where e.family_id = f.id)), f.created_at) end as at) n
			where n.at > ${since} and n.at <= ${until} and f.merged_into_id is null and not ('guardian' = any(f.roles))
			and not exists (select 1 from family_emails e where e.family_id = f.id and cardinality(e.roles) > 0) and not exists (select 1 from board_members b where b.email = lower(f.email)) order by n.at`,
		db()`select family_id, family_name, email, kind, created_at from tour_holds where created_at > ${since} and created_at <= ${until} and status <> 'cancelled' order by created_at`,
		currentOnCall(now),
	]);
	const link = (key: string) => `${portalOrigin()}/admin/families?family=${key}`;
	const section = (title: string, lines: string[]) => lines.length ? [`${title} (${lines.length})`, ...lines.map((line) => `• ${line}`), ''] : [];
	const interviews = inquiries.filter((row) => row.contact_type === 'interview');
	const other = inquiries.filter((row) => row.contact_type !== 'interview');
	const lines = [
		...section('Interview requests', interviews.map((row) => `${row.name || row.email} · ${row.email}${row.phone ? ` · ${row.phone}` : ''} · ${link(row.id)}`)),
		...section('Other inquiries and sign-ups', other.map((row) => `${LABELS[row.contact_type] ?? 'Inquiry'}: ${row.name || row.email} · ${row.email} · ${link(row.id)}`)),
		...section('Tour requests', tours.map((row) => `${row.family_name || row.email} · ${row.email} · ${link(String(row.family_id))}`)),
		...section('New portal accounts', accounts.map((row) => `${row.name || row.email} · ${row.email} · ${link(String(row.id))}`)),
		...section('Updates list sign-ups', signups.map((row) => `${row.email}${row.source ? ` · ${row.source}` : ''}`)),
	];
	const count = interviews.length + other.length + tours.length + accounts.length + signups.length;
	const day = formatLongDate(chicagoToday(now));
	const body = [
		`Hi ${member ? firstName(member) : 'there'},`,
		'',
		count ? `Here’s who showed interest in the last 24 hours (to ${formatChicago(now.toISOString())}). Reach out to anyone you think should hear from the board.` : 'No new interest in the last 24 hours.',
		'',
		...lines,
		`All families: ${portalOrigin()}/admin/families`,
		'When you reach someone, click Contacted on their record.',
	].join('\n');
	return { subject: `Daily summary, ${day}: ${count} new`, body, toEmail: member?.email ?? '', toName: member?.name ?? '', count };
}

/** The hour (0-23) on the America/Chicago clock at `now` (CST or CDT, whichever is in effect). */
export function chicagoHour(now = new Date()): number {
	return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: '2-digit', hourCycle: 'h23' }).format(now));
}

/**
 * The daily summary goes at 7 AM Central. Netlify cron is UTC with no DST, so the function is scheduled
 * at both 12:00 and 13:00 UTC and only the run that lands in the 7 o'clock Chicago hour proceeds:
 * CST (UTC-6, Nov-Mar) 13:00 UTC = 7:00 AM; CDT (UTC-5, Mar-Nov) 12:00 UTC = 7:00 AM.
 */
export function boardSummaryDue(now = new Date()): boolean {
	return chicagoHour(now) === 7;
}

/** "Preview today's summary" (admin button): compose into the outbox as a preview. Never sends. */
export async function previewBoardDailySummary(now = new Date()): Promise<{ saved: boolean; id: string }> {
	const summary = await composeBoardDailySummary(now);
	const saved = await saveOutbox({ kind: 'daily-summary', dedupeKey: `daily-summary-preview:${chicagoToday(now)}`, toEmail: summary.toEmail, toName: summary.toName, subject: summary.subject, body: summary.body, status: 'preview', replace: true });
	if (saved.saved) return saved;
	const [row] = await db()`select id from board_outbox where dedupe_key = ${`daily-summary-preview:${chicagoToday(now)}`}`;
	return { saved: false, id: row ? String(row.id) : '' };
}

/**
 * The scheduled daily summary (board-daily-summary function): at most one per Central date, keyed
 * `daily-summary:<YYYY-MM-DD>` in the outbox, so a second invocation (two UTC hours, a retry, two
 * instances) finds the key taken and sends nothing. Skipped, and recorded, when nobody is on call or
 * nothing happened in the last 24 hours. Sends only to the current on-call member.
 */
export async function runBoardDailySummary(options: BoardSendOptions = {}): Promise<{ status: string; id: string }> {
	const now = options.now ?? new Date();
	const summary = await composeBoardDailySummary(now);
	const skip = !summary.toEmail ? 'no one on call' : !summary.count ? 'nothing in the last 24 hours' : '';
	const saved = await saveOutbox({ kind: 'daily-summary', dedupeKey: `daily-summary:${chicagoToday(now)}`, toEmail: summary.toEmail, toName: summary.toName, subject: summary.subject, body: summary.body,
		...(skip ? { status: 'skipped', error: skip } : {}) });
	if (!saved.saved) return { status: 'already-done', id: '' };
	return { status: skip ? 'skipped' : await deliverOutbox(saved.id, options), id: saved.id };
}

// ---- Board members ----

/**
 * Add a board member with Board access (portal/src/lib/board-access.ts: families, notes, Contacted,
 * the schedule read only), ADDED to whatever access they already have: an existing account keeps
 * Admin, Super admin, Teacher and the rest (roles add up; nothing is removed). A new person gets an
 * account with Board only (never Admin), like People's Add person. Super admins only (as on People): board members get families' details. The board
 * invite is the one email they get (grantAccess notify:false skips the usual access email); it goes
 * once per address, through the board outbox (local mode logs it, never sends).
 */
export async function addBoardMember(input: { name: string; email: string; by: string; superAdmin: boolean }, options: BoardSendOptions = {}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
	await dbReady();
	const email = input.email.trim().toLowerCase(), name = oneLine(input.name, 120);
	if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) return { ok: false, error: 'Enter an email address like name@example.com.' };
	if (!name) return { ok: false, error: 'Enter their name.' };
	// Board members receive families' details (interview requests, the daily summary): super admins choose them, as on People.
	if (input.superAdmin !== true) return { ok: false, error: 'Only a super admin can add board members.' };
	// A student's own sign-in never gets access (sessionAccess limits it to their pages): refuse before writing anything.
	const [studentLogin] = await db()`select 1 from family_emails where email = ${email} and child_id is not null`;
	if (studentLogin) return { ok: false, error: 'That email is a student’s own sign-in. Use the board member’s own email.' };
	const [existing] = await db()`select id from board_members where email = ${email}`;
	const id = existing ? String(existing.id) : randomUUID();
	if (existing) await db()`update board_members set name = ${name} where id = ${id}`;
	else await db()`insert into board_members (id, email, name, created_by) values (${id}, ${email}, ${name}, ${input.by.slice(0, 254)})`;
	const granted = await grantAccess({ email, roles: ['board'], by: input.by, notify: false });
	if (!granted.ok) return granted;
	// A new account gets their name; an existing one keeps its own.
	await db()`update families f set name = ${name} from family_emails e where e.email = ${email} and e.family_id = f.id and f.name = ''`;
	const invite = await saveOutbox({
		kind: 'board-invite', dedupeKey: `board-invite:${email}`, toEmail: email, toName: name,
		subject: 'You’re on the TCA portal as a board member',
		body: [
			`Hi ${firstName({ name, email })},`, '',
			'You’ve been added to the Trinity Classical Academy portal as a board member, with Board access.',
			'You can see every family who has reached out, their applications, requests and notes, and the board’s on-call schedule. You can add notes and click Contacted.', '',
			`Sign in with this email (${email}) at ${portalOrigin()}. Use “Continue with Google” or we’ll email you a sign-in link.`, '',
			`On-call schedule: ${portalOrigin()}/admin/board`,
			'When it’s your week, you’ll get an email for each interview request and a short summary each morning at 7. Call the family that day, then click Contacted on their record.',
		].join('\n'),
	});
	if (invite.saved) await deliverOutbox(invite.id, options);
	return { ok: true, id };
}

/**
 * Add Board role: give a board member who already has a portal account the Board role, ON TOP of what
 * they have. Roles add up (docs/board-role-design.md): Admin, Super admin, Teacher, Finance… all stay;
 * nothing is ever removed. Every sign-in email of theirs gets it. Idempotent: someone who already has
 * Board is left as is (added: false). Super admins only (superAdmin must be exactly true). No email,
 * no account made (a member without one is added through Add as board member, which sends the invite).
 * The board list, rotation and on-call are untouched.
 */
export async function addBoardRole(input: { id: string; by: string; superAdmin: boolean }): Promise<{ ok: true; added: boolean } | { ok: false; error: string }> {
	if (input.superAdmin !== true) return { ok: false, error: 'Only a super admin can give board members the Board role.' };
	if (!uuid(input.id)) return { ok: false, error: 'That board member is gone. Reload and try again.' };
	await dbReady();
	const [member] = await db()`select b.email, exists (select 1 from family_emails e where e.email = b.email and e.child_id is null) as has_account from board_members b where b.id = ${input.id}`;
	if (!member) return { ok: false, error: 'That board member is gone. Reload and try again.' };
	if (!member.has_account) return { ok: false, error: 'They don’t have a portal account yet. Use Add as board member to make one (that sends their board invite).' };
	const emails = await personEmails(String(member.email));
	// Append only where it's missing: other roles keep their order, and a second click changes nothing.
	const rows = await db()`update family_emails set roles = array_append(roles, 'board') where email in ${db()(emails)} and child_id is null and not ('board' = any(roles)) returning email`;
	return { ok: true, added: rows.length > 0 };
}

/** Add Board role to everyone on the board list who has an account and lacks it. Additive and idempotent, no email. Super admins only. */
export async function addBoardRoleToAll(input: { by: string; superAdmin: boolean }): Promise<{ ok: true; added: number; noAccount: number } | { ok: false; error: string }> {
	if (input.superAdmin !== true) return { ok: false, error: 'Only a super admin can give board members the Board role.' };
	await dbReady();
	const members = await db()`select b.id, exists (select 1 from family_emails e where e.email = b.email and e.child_id is null) as has_account from board_members b order by b.created_at, b.id`;
	let added = 0, noAccount = 0;
	for (const member of members) {
		if (!member.has_account) { noAccount += 1; continue; }
		const outcome = await addBoardRole({ id: String(member.id), by: input.by, superAdmin: true });
		if (outcome.ok && outcome.added) added += 1;
	}
	return { ok: true, added, noAccount };
}

/**
 * Off the board list and the rotation, and the Board role goes with it (unless they are still on the
 * list under another of their sign-in emails). Their portal account and any other access (Admin
 * included) stay. Super admins only.
 */
export async function removeBoardMember(input: { id: string; by: string; superAdmin: boolean }): Promise<{ ok: true } | { ok: false; error: string }> {
	if (input.superAdmin !== true) return { ok: false, error: 'Only a super admin can remove board members.' };
	if (!uuid(input.id)) return { ok: false, error: 'That board member is gone. Reload and try again.' };
	await dbReady();
	const [member] = await db()`delete from board_members where id = ${input.id} returning email`;
	if (!member) return { ok: true };
	const emails = await personEmails(String(member.email));
	// Still on the board under another of their emails: they keep Board.
	const [stillOn] = await db()`select 1 from board_members where email in ${db()(emails)}`;
	if (stillOn) return { ok: true };
	// Board only; every other role stays, in its order.
	await db()`update family_emails set roles = array_remove(roles, 'board') where email in ${db()(emails)} and 'board' = any(roles)`;
	return { ok: true };
}

/** "Contacted by Morgan Ellis on Dec 8, 2026": the note the Contacted button adds. */
export function contactedNote(name: string, now = new Date()): string {
	return `Contacted by ${name.trim() || 'staff'} on ${formatChicago(now.toISOString(), false)}`;
}

/** Matches contactedNote's stamp (Postgres and JavaScript), not a note that merely starts "Contacted by phone". */
export const CONTACTED_NOTE_PATTERN = '^Contacted by [^\\n]+ on [A-Z][a-z]+ [0-9]{1,2}, [0-9]{4}';

/** A board member's name for this sign-in email, else ''. */
export async function boardMemberName(email: string): Promise<string> {
	await dbReady();
	const [row] = await db()`select name from board_members where email = ${email.trim().toLowerCase()}`;
	return row ? String(row.name) : '';
}

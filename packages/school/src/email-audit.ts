import { likePattern } from './csv.ts';
import { db, dbReady } from './db.ts';
import { EMAILS } from './email-catalog.ts';
import { TEST_PREFIX, UNLABELED, emailKindLabel } from './email-kinds.ts';
import { isLocalDev } from './dev/local-guard.ts';

/**
 * Developer → Emails → Audit log: every attempt in email_log, searchable and filtered
 * in SQL, with a summary of volume (by email and by recipient) for the same filters.
 */

/** What happened to one attempt, from email_log's delivered and reason. */
export const AUDIT_RESULTS = [
	{ value: 'sent', label: 'Sent', tone: 'b-green' },
	{ value: 'failed', label: 'Rejected', tone: 'b-red' },
	{ value: 'turned-off', label: 'Turned off', tone: 'b-gray' },
	{ value: 'duplicate', label: 'Duplicate', tone: 'b-gold' },
	{ value: 'not-sent', label: 'Not sent', tone: 'b-gray' },
] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number]['value'];

export const AUDIT_RANGES = [
	{ value: '1', label: 'Last 24 hours' },
	{ value: '7', label: 'Last 7 days' },
	{ value: '30', label: 'Last 30 days' },
	{ value: 'all', label: 'All time' },
] as const;
export type AuditRange = (typeof AUDIT_RANGES)[number]['value'];

/** Why an attempt didn't go, in plain words. */
export const REASON_LABELS: Record<string, string> = {
	'turned-off': 'Turned off in Developer → Emails',
	duplicate: 'Same email to the same address in the last two minutes',
	'dev-local': 'Local development (never sent)',
	'resend-not-configured': 'No email service configured (RESEND_API_KEY unset)',
	'resend-rejected': 'Rejected by Resend',
	'no-recipient': 'No address to send to',
};

/** Template filter value for rows logged without a key (before every send carried one). */
export const UNLABELED_FILTER = '_none';
export const AUDIT_PAGE = 100;
export const AUDIT_MAX = 2000;

export type AuditFilters = { q: string; template: string; result: AuditResult | ''; range: AuditRange; limit: number };

export function parseAuditFilters(params: URLSearchParams): AuditFilters {
	const result = AUDIT_RESULTS.find((item) => item.value === params.get('result'))?.value ?? '';
	const range = AUDIT_RANGES.find((item) => item.value === params.get('range'))?.value ?? '30';
	const asked = Number.parseInt(params.get('limit') || '', 10);
	const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.ceil(asked / AUDIT_PAGE) * AUDIT_PAGE, AUDIT_MAX) : AUDIT_PAGE;
	return { q: (params.get('q') || '').trim().slice(0, 200), template: (params.get('template') || '').trim().slice(0, 200), result, range, limit };
}

const CATALOG_NAMES: Record<string, string> = Object.fromEntries(EMAILS.map((item) => [item.key, item.name]));
/** The readable name of a logged template key ('' → "Unlabeled (legacy)"). */
export function emailLabel(key: string): string {
	return emailKindLabel(key, CATALOG_NAMES);
}
export function auditResult(row: { delivered: boolean; reason: string }): AuditResult {
	if (row.delivered) return 'sent';
	if (row.reason === 'resend-rejected') return 'failed';
	if (row.reason === 'turned-off' || row.reason === 'duplicate') return row.reason;
	return 'not-sent';
}
export function auditResultInfo(row: { delivered: boolean; reason: string }) {
	return AUDIT_RESULTS.find((item) => item.value === auditResult(row))!;
}
export function reasonLabel(reason: string): string {
	return REASON_LABELS[reason] ?? reason;
}

type Sql = ReturnType<typeof db>;
type Fragment = ReturnType<Sql>;

/** The SQL conditions for the filters; `withResult: false` leaves the result out (for the summary). */
function conditions(sql: Sql, filters: AuditFilters, withResult = true): Fragment {
	const parts: Fragment[] = [];
	if (filters.range !== 'all') parts.push(sql`at > now() - make_interval(days => ${Number(filters.range)})`);
	if (filters.q) {
		const pattern = likePattern(filters.q);
		parts.push(sql`(recipient ilike ${pattern} escape '\\' or subject ilike ${pattern} escape '\\')`);
	}
	if (filters.template === UNLABELED_FILTER) parts.push(sql`template = ''`);
	else if (filters.template === 'group:staff') parts.push(sql`template like 'staff.%'`);
	else if (filters.template === 'group:test') parts.push(sql`template like ${`${TEST_PREFIX}%`}`);
	else if (filters.template) parts.push(sql`template = ${filters.template}`);
	if (withResult && filters.result) {
		if (filters.result === 'sent') parts.push(sql`delivered`);
		else if (filters.result === 'failed') parts.push(sql`not delivered and reason = 'resend-rejected'`);
		else if (filters.result === 'not-sent') parts.push(sql`not delivered and reason not in ('resend-rejected', 'turned-off', 'duplicate')`);
		else parts.push(sql`not delivered and reason = ${filters.result}`);
	}
	return parts.reduce((all, part) => sql`${all} and ${part}`, sql`true`);
}

export type AuditRow = { id: string; at: string; template: string; label: string; recipient: string; subject: string; delivered: boolean; reason: string; result: AuditResult; hasBody: boolean };

function mapRow(row: Record<string, unknown>): AuditRow {
	const delivered = Boolean(row.delivered), reason = String(row.reason ?? '');
	const template = String(row.template ?? '');
	return {
		id: String(row.id), at: new Date(row.at as string).toISOString(), template, label: emailLabel(template),
		recipient: String(row.recipient ?? ''), subject: String(row.subject ?? ''), delivered, reason,
		result: auditResult({ delivered, reason }), hasBody: Boolean(row.has_body),
	};
}

/** Newest first, up to `filters.limit`; `more` when there are older rows. */
export async function listEmailLog(filters: AuditFilters): Promise<{ rows: AuditRow[]; more: boolean }> {
	await dbReady();
	const sql = db();
	const rows = await sql`select id, at, template, recipient, subject, delivered, reason, (body_text is not null or body_html is not null) as has_body
		from email_log where ${conditions(sql, filters)} order by at desc, id desc limit ${filters.limit + 1}`;
	return { rows: rows.slice(0, filters.limit).map(mapRow), more: rows.length > filters.limit };
}

export type AuditSummary = {
	total: number; sent: number; failed: number; turnedOff: number; duplicate: number; notSent: number; recipients: number;
	byTemplate: { template: string; label: string; count: number; sent: number }[];
	byRecipient: { recipient: string; count: number }[];
};

/** Volume for the range, search and template (not the result filter, so each result's count shows). */
export async function emailLogSummary(filters: AuditFilters, top = 6): Promise<AuditSummary> {
	await dbReady();
	const sql = db();
	const where = conditions(sql, filters, false);
	const [[totals], templates, recipients] = await Promise.all([
		sql`select count(*)::int as total,
			count(*) filter (where delivered)::int as sent,
			count(*) filter (where not delivered and reason = 'resend-rejected')::int as failed,
			count(*) filter (where not delivered and reason = 'turned-off')::int as turned_off,
			count(*) filter (where not delivered and reason = 'duplicate')::int as duplicate,
			count(distinct lower(recipient))::int as recipients
			from email_log where ${where}`,
		sql`select template, count(*)::int as n, count(*) filter (where delivered)::int as sent from email_log where ${where} group by template order by n desc, template limit ${top}`,
		sql`select lower(recipient) as recipient, count(*)::int as n from email_log where ${where} and recipient <> '' group by lower(recipient) order by n desc, lower(recipient) limit ${top}`,
	]);
	const total = Number(totals.total), sent = Number(totals.sent), failed = Number(totals.failed), turnedOff = Number(totals.turned_off), duplicate = Number(totals.duplicate);
	return {
		total, sent, failed, turnedOff, duplicate, notSent: total - sent - failed - turnedOff - duplicate, recipients: Number(totals.recipients),
		byTemplate: templates.map((row) => ({ template: String(row.template), label: emailLabel(String(row.template)), count: Number(row.n), sent: Number(row.sent) })),
		byRecipient: recipients.map((row) => ({ recipient: String(row.recipient), count: Number(row.n) })),
	};
}

/** Attempts and sends per template key over the last `days` days (Templates shows each email's). */
export async function templateVolume(days = 30): Promise<Record<string, { count: number; sent: number }>> {
	await dbReady();
	const rows = await db()`select template, count(*)::int as n, count(*) filter (where delivered)::int as sent from email_log
		where at > now() - make_interval(days => ${days}) group by template`;
	return Object.fromEntries(rows.map((row) => [String(row.template), { count: Number(row.n), sent: Number(row.sent) }]));
}

/** Every template key that appears in the log, with its name, for the filter. */
export async function loggedTemplates(): Promise<{ value: string; label: string }[]> {
	await dbReady();
	const rows = await db()`select distinct template from email_log`;
	return rows.map((row) => String(row.template))
		.map((key) => ({ value: key || UNLABELED_FILTER, label: key ? emailLabel(key) : UNLABELED }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

export type AuditEntry = AuditRow & { resendId: string; bodyText: string | null; bodyHtml: string | null };

export async function getEmailLogEntry(id: string): Promise<AuditEntry | null> {
	if (!/^\d{1,18}$/.test(id)) return null;
	await dbReady();
	const [row] = await db()`select id, at, template, recipient, subject, delivered, reason, resend_id, body_text, body_html,
		(body_text is not null or body_html is not null) as has_body from email_log where id = ${id}`;
	if (!row) return null;
	return { ...mapRow(row), resendId: String(row.resend_id ?? ''), bodyText: row.body_text == null ? null : String(row.body_text), bodyHtml: row.body_html == null ? null : String(row.body_html) };
}

export const resendDashboardUrl = (id: string) => `https://resend.com/emails/${encodeURIComponent(id)}`;

/**
 * Ask Resend what last happened to one message (delivered, bounced, opened…). Only on request
 * from the detail sheet; a short timeout, and any failure comes back as a message, never thrown.
 */
export async function resendStatus(id: string, fetcher: typeof fetch = fetch): Promise<{ ok: true; lastEvent: string } | { ok: false; error: string }> {
	const key = process.env.RESEND_API_KEY ?? '';
	if (!key) return { ok: false, error: 'No RESEND_API_KEY in this environment.' };
	if (isLocalDev()) return { ok: false, error: 'Not checked in local development.' };
	if (!/^[\w-]{1,200}$/.test(id)) return { ok: false, error: 'Not a Resend message id.' };
	try {
		const response = await fetcher(`https://api.resend.com/emails/${id}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(4000) });
		if (!response.ok) return { ok: false, error: `Resend answered ${response.status}.` };
		const body = await response.json() as { last_event?: unknown };
		return typeof body?.last_event === 'string' ? { ok: true, lastEvent: body.last_event } : { ok: false, error: 'Resend didn’t say.' };
	} catch {
		return { ok: false, error: 'Couldn’t reach Resend.' };
	}
}

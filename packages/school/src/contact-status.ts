import { db, dbReady } from './db.ts';
import { CONTACTED_NOTE_PATTERN } from './board.ts';
import { OUTREACH_TEMPLATES } from './email-catalog.ts';
import type { IncomingRow } from './incoming/model.ts';

/**
 * Whether anyone has contacted a family, kept apart from where they are in the pipeline.
 * Worked out from history already on file (inquiry_activity, family_activity, email_log);
 * nothing is stored. Opening a mailto link proves only that an email window opened, so on
 * its own it is never "Contacted".
 */
export const CONTACT_STATES = [
	{ value: 'none', label: 'Not contacted' },
	{ value: 'opened', label: 'Email opened, not confirmed sent' },
	{ value: 'contacted', label: 'Contacted' },
] as const;
export type ContactState = (typeof CONTACT_STATES)[number]['value'];
/** `at` and `by`: the latest contact (or email opened); null / '' when not known. `by` is a staff email, "Formaloo" or "Portal". */
export type ContactStatus = { state: ContactState; at: string | null; by: string };
export const contactStateLabel = (state: ContactState) => CONTACT_STATES.find((item) => item.value === state)!.label;

type Mark = { at: string; by: string };
export type ContactEvidence = {
	/** Inquiry id → its Mark contacted entries and its mailto clicks. */
	inquiries: Map<string, { contacted: Mark[]; emailed: Mark[] }>;
	/** Family (account) id → its "Contacted by …" notes. */
	families: Map<string, Mark[]>;
	/** Lowercase address → when the portal last delivered it an outreach email. */
	delivered: Map<string, string>;
};
export const noContactEvidence = (): ContactEvidence => ({ inquiries: new Map(), families: new Map(), delivered: new Map() });

export async function loadContactEvidence(): Promise<ContactEvidence> {
	await dbReady();
	const sql = db();
	const [activity, notes, emails] = await Promise.all([
		sql`select inquiry_id, kind, at, by from inquiry_activity where kind in ('contacted', 'emailed')`,
		sql`select family_id, at, by from family_activity where kind = 'note' and note ~ ${CONTACTED_NOTE_PATTERN}`,
		sql`select lower(recipient) as email, max(at) as at from email_log where delivered and template in ${sql(OUTREACH_TEMPLATES)} group by lower(recipient)`,
	]);
	const mark = (row: Record<string, unknown>): Mark => ({ at: new Date(row.at as string).toISOString(), by: String(row.by ?? '') });
	const evidence = noContactEvidence();
	for (const row of activity) {
		const id = String(row.inquiry_id), entry = evidence.inquiries.get(id) ?? { contacted: [], emailed: [] };
		entry[row.kind as 'contacted' | 'emailed'].push(mark(row));
		evidence.inquiries.set(id, entry);
	}
	for (const row of notes) evidence.families.set(String(row.family_id), [...(evidence.families.get(String(row.family_id)) ?? []), mark(row)]);
	for (const row of emails) evidence.delivered.set(String(row.email), new Date(row.at).toISOString());
	return evidence;
}

const NONE: ContactStatus = { state: 'none', at: null, by: '' };
/** The latest of these; one with no date only wins when nothing has one. */
const latest = (items: ContactStatus[]) => [...items].sort((a, b) => (b.at ? Date.parse(b.at) : 0) - (a.at ? Date.parse(a.at) : 0))[0];
const as = (state: ContactState) => (mark: Mark): ContactStatus => ({ state, ...mark });

/** One inquiry's contact status, from its own history and its contacted_at. */
export function inquiryContact(row: Pick<IncomingRow, 'id' | 'contactedAt' | 'contactedBy' | 'externalSource' | 'details'>, evidence: ContactEvidence): ContactStatus {
	const { contacted, emailed } = evidence.inquiries.get(row.id) ?? { contacted: [], emailed: [] };
	if (contacted.length) return latest(contacted.map(as('contacted')));
	if (row.contactedAt) {
		// A mailto click used to stamp contacted_at/contacted_by itself, with the clicker's name. Any other
		// stamp (Formaloo's import) is a real contact, whoever has opened an email since.
		const fromClick = emailed.some((click) => !row.contactedBy || click.by === row.contactedBy);
		if (!fromClick) return { state: 'contacted', at: row.contactedAt, by: row.contactedBy ?? '' };
		// The click wrote over Formaloo's own stamp: they were contacted, but the date is gone.
		if (row.externalSource === 'formaloo' && row.details?.formalooStatus) return { state: 'contacted', at: null, by: 'Formaloo' };
	}
	return emailed.length ? latest(emailed.map(as('opened'))) : NONE;
}

/** The whole family's: any confirmed contact wins, then any opened email. */
export function familyContact(family: { accountId?: string; emails: string[]; inquiries: Parameters<typeof inquiryContact>[0][] }, evidence: ContactEvidence): ContactStatus {
	const inquiries = family.inquiries.map((row) => inquiryContact(row, evidence));
	const notes = (family.accountId && evidence.families.get(family.accountId)) || [];
	const delivered = family.emails.map((email) => evidence.delivered.get(email.toLowerCase())).filter((at): at is string => !!at);
	const confirmed = [...inquiries.filter((item) => item.state === 'contacted'), ...notes.map(as('contacted')), ...delivered.map((at) => as('contacted')({ at, by: 'Portal' }))];
	if (confirmed.length) return latest(confirmed);
	return latest(inquiries.filter((item) => item.state === 'opened')) ?? NONE;
}

/**
 * The inquiry as it really stands: a contacted stamp left by an old mailto click is taken off
 * (it is still waiting on a reply), so follow-up and the next step don't count it as answered.
 */
export function withTrueContact(row: IncomingRow, evidence: ContactEvidence): IncomingRow {
	const contact = inquiryContact(row, evidence);
	if (contact.state === 'contacted') return { ...row, contactedAt: contact.at, contactedBy: contact.by || null };
	return row.contactedAt ? { ...row, status: row.status === 'contacted' ? 'new' : row.status, contactedAt: null, contactedBy: null } : row;
}

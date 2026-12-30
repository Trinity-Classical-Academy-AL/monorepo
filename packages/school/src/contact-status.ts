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

export type DirectoryHistory = {
	evidence: ContactEvidence;
	/** Updates-list sign-ups, newest first (as listUpdateSignups). */
	signups: { email: string; createdAt: string; source: string }[];
	/** Removed families (soft delete): account id or lowercase email → when it was removed. */
	hidden: Map<string, string>;
};

/**
 * The Families list's small "who, when" lists in one round trip: contact history, updates-list sign-ups and
 * removed families. One statement because the page has a query ceiling (tests/e2e/flows.playwright.mjs).
 */
export async function loadDirectoryHistory(): Promise<DirectoryHistory> {
	await dbReady();
	const sql = db();
	const rows = await sql`
		select kind as list, inquiry_id::text as key, at, by from inquiry_activity where kind in ('contacted', 'emailed')
		union all
		select 'note', family_id::text, at, by from family_activity where kind = 'note' and note ~ ${CONTACTED_NOTE_PATTERN}
		union all
		select 'delivered', lower(recipient), max(at), '' from email_log where delivered and template in ${sql(OUTREACH_TEMPLATES)} group by lower(recipient)
		union all
		select 'signup', email, created_at, source from updates_list
		union all
		select 'hidden', key, hidden_at, '' from family_hidden
		order by at desc`;
	const evidence = noContactEvidence(), signups: DirectoryHistory['signups'] = [], hidden = new Map<string, string>();
	for (const row of rows) {
		const key = String(row.key), at = new Date(row.at).toISOString(), by = String(row.by ?? '');
		if (row.list === 'contacted' || row.list === 'emailed') {
			const entry = evidence.inquiries.get(key) ?? { contacted: [], emailed: [] };
			entry[row.list as 'contacted' | 'emailed'].push({ at, by });
			evidence.inquiries.set(key, entry);
		} else if (row.list === 'note') evidence.families.set(key, [...(evidence.families.get(key) ?? []), { at, by }]);
		else if (row.list === 'delivered') evidence.delivered.set(key, at);
		else if (row.list === 'signup') signups.push({ email: key, createdAt: at, source: by });
		else hidden.set(key, at);
	}
	return { evidence, signups, hidden };
}
export const loadContactEvidence = async (): Promise<ContactEvidence> => (await loadDirectoryHistory()).evidence;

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

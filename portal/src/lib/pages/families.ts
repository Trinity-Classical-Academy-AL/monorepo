import type { AstroGlobal } from 'astro';
import {
	addFamilyNote, addIncomingNote, deleteFamilyNote, deleteIncomingNote, editFamilyNote, editIncomingNote, mayChangeNote, type NoteActor, csvResponse, formatChicago, incomingActivity, incomingDate, listFamilyAccounts, listFamilyActivity, listIncoming, listJoinRequests,
	markContacted, markProspectEmailed, toCsv,
	listApplications, syncApplications, type Application, type FamilyAccount, type IncomingRow,
	createTeacherApplication, db, resendClassReachLink, setApplicationStatus, getTourRequest, markFamilyEnrolled,
	enrollmentGrade, listProspectChildren, prospectChildYears, removeProspectChild, saveProspectChild, type ProspectChild, boardMemberName, contactedNote, CONTACTED_NOTE_PATTERN,
	contactStateLabel, familyContact, isPlaceholderInquiry, loadDirectoryHistory, noContactEvidence, withTrueContact, type ContactStatus,
} from '@tca/school';
import { newTour, tourRequestActions, withParams } from './tour-request.ts';
import { MILESTONES, canProposeTour, milestone, nextStep, type Milestone, type NextStep } from '../next-step.ts';
import { boardActions } from '../board-access.ts';
import { runActions } from '../actions.ts';
import { csrfToken } from '../security.ts';

/**
 * Families directory. A family is a household: one portal account and/or the
 * emails we know for it. The moment we have an email, there is a family.
 * Sources are grouped by email: an account claims all of its emails; inquiries and
 * updates-list sign-ups join the account that owns their email, or start an
 * email-only family. Stage is derived from what the family has done.
 */
export const STAGES = [
	{ value: 'staff', label: 'Staff' },
	{ value: 'updates', label: 'Updates list' },
	{ value: 'inquired', label: 'Inquired' },
	{ value: 'account', label: 'Has account' },
	{ value: 'tour', label: 'Tour booked' },
	// The open application's own milestone (applications.status), in pipeline order.
	{ value: 'requested', label: 'Interview requested' },
	{ value: 'interview', label: 'Interviewing' },
	{ value: 'approved', label: 'Approved' },
	{ value: 'applied', label: 'Applied' },
	{ value: 'accepted', label: 'Accepted' },
	{ value: 'enrolled', label: 'Enrolled' },
] as const;
export type Stage = (typeof STAGES)[number]['value'];
export const stageLabel = (stage: Stage) => STAGES.find((item) => item.value === stage)!.label;
const APP_STAGE: Record<string, Stage> = { requested: 'requested', interview: 'interview', approved: 'approved', application_submitted: 'applied', accepted: 'accepted' };
/** Portal roles that make an account school staff rather than a family (packages/school access.ts PERSON_ROLES). */
const STAFF_ROLES = new Set(['staff', 'teacher', 'admin', 'super_admin', 'finance', 'developer', 'board']);
/**
 * The admissions pipeline (the Prospects tab): everyone not yet enrolled who has
 * reached out, toured, applied or holds a family account. Staff accounts and
 * updates-list-only sign-ups aren't prospects; they stay on All.
 */
export const isProspect = (row: Pick<DirectoryFamily, 'stage'>) => row.stage !== 'enrolled' && row.stage !== 'staff' && row.stage !== 'updates';

/** Follow-up on the family's inquiries: '' when there is nothing to follow up. */
export const FOLLOW_UPS = [
	{ value: 'new', label: 'Needs reply' },
	{ value: 'overdue', label: 'No reply 14+ days' },
	{ value: 'contacted', label: 'Contacted' },
	{ value: 'confirmed', label: 'Confirmed' },
	{ value: 'cancelled', label: 'Cancelled' },
] as const;
export type FollowUp = (typeof FOLLOW_UPS)[number]['value'] | '';
export const followUpLabel = (value: FollowUp) => FOLLOW_UPS.find((item) => item.value === value)?.label ?? '—';

const DAY = 86400000;

/**
 * One row of a family's log. `source` says which store holds it (family_activity or
 * inquiry_activity) and `parent` its family or inquiry id. `canChange`: a staff note
 * this viewer may edit or delete (the server checks again). `who` is the short actor
 * shown on the row (full `by` stays in a tooltip); `detail` is the event's text unless
 * it only repeats the label ("Marked contacted", "Imported from netlify-forms").
 */
export type FeedItem = {
	id: string; at: string; by: string; who: string; label: string; note: string; detail: string; kind: string;
	source: 'family' | 'inquiry'; parent: string; editedAt: string | null; canChange: boolean;
};
/** "michelle.taylor@school.org" → "Michelle". Non-email actors ("netlify-forms", "Website") pass through. */
export function feedActor(by: string): string {
	const value = by.trim();
	const at = value.indexOf('@');
	if (at < 1) return value;
	const first = value.slice(0, at).split(/[._+-]/)[0];
	return first ? first[0].toUpperCase() + first.slice(1).toLowerCase() : value;
}
/** Boilerplate an event writes about itself; it says nothing the label and actor don't. */
export function eventDetail(kind: string, label: string, by: string, note: string): string {
	const text = note.trim(), plain = text.toLowerCase();
	if (kind === 'note') return text;
	if (!text || plain === label.toLowerCase()) return '';
	if (kind === 'contacted' && plain === 'marked contacted') return '';
	if (kind === 'emailed' && plain === 'opened email') return '';
	if (kind === 'imported' && plain === `imported from ${by.trim().toLowerCase()}`) return '';
	return text;
}
const FEED_LABELS: Record<string, string> = {
	note: 'Note', merged: 'Families combined', request: 'Join request', joined: 'Joined',
	imported: 'Imported', contacted: 'Marked contacted', emailed: 'Opened email', status: 'Status changed',
};
/** A portal account's placeholder record isn't an import: the portal made it from the account. */
const fromAccount = (kind: string, by: string) => kind === 'imported' && by === 'portal-account';
export const feedLabel = (kind: string, by: string) => fromAccount(kind, by) ? 'Added from portal account' : FEED_LABELS[kind] ?? kind;
/** Family notes and every inquiry's contact history, newest first. */
export async function familyFeed(row: Pick<DirectoryFamily, 'account' | 'inquiries'>, viewer?: NoteActor): Promise<FeedItem[]> {
	const [own, ...perInquiry] = await Promise.all([
		row.account ? listFamilyActivity(row.account.id) : Promise.resolve([]),
		...row.inquiries.map((inquiry) => incomingActivity(inquiry.id)),
	]);
	const item = (source: FeedItem['source'], parent: string) => (entry: { id: string; at: string; by: string; kind: string; note: string; editedAt: string | null }): FeedItem => ({
		id: entry.id, at: entry.at, by: entry.by, who: fromAccount(entry.kind, entry.by) ? '' : feedActor(entry.by), label: feedLabel(entry.kind, entry.by), note: entry.note,
		detail: eventDetail(entry.kind, feedLabel(entry.kind, entry.by), entry.by, entry.note), kind: entry.kind,
		source, parent, editedAt: entry.editedAt, canChange: entry.kind === 'note' && !!viewer && mayChangeNote(entry.by, viewer),
	});
	return oneEntryPerContact([...own.map(item('family', row.account?.id ?? '')), ...perInquiry.flatMap((list, index) => list.map(item('inquiry', row.inquiries[index].id)))]
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)));
}

const CONTACTED_NOTE = new RegExp(CONTACTED_NOTE_PATTERN);
/** How long after its note a Mark contacted press writes its "Marked contacted" entries (one per inquiry). */
const CONTACT_ACTION_WINDOW = 60_000;
/**
 * One Mark contacted press writes a note ("Contacted by Office on Dec 28, 2026 · anything typed") and,
 * right after it, a "Marked contacted" entry on each inquiry it marked. The feed shows that press once:
 * the note, which keeps the staff's words and stays editable. Display only: nothing stored changes.
 * A "Marked contacted" entry is folded into a note only when it says nothing more than its label, was
 * written by the same person within a minute after it, and that note still starts with the contact stamp
 * (edits to the typed part keep it). Everything else (other notes, a Mark replied with no note, a
 * separate later press, a note whose stamp was edited away) stays on its own row.
 */
export function oneEntryPerContact(items: FeedItem[]): FeedItem[] {
	const stamps = new Map(items.filter((item) => item.kind === 'note' && CONTACTED_NOTE.test(item.note)).map((note) => [note, new Set<string>()]));
	const folded = new Set<FeedItem>();
	// Oldest first; a press marks each inquiry once, so a note takes at most one entry per inquiry.
	for (const entry of [...items].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
		if (entry.kind !== 'contacted' || entry.detail) continue;
		const at = Date.parse(entry.at), gap = (note: FeedItem) => at - Date.parse(note.at);
		const note = [...stamps].filter(([note, inquiries]) => note.by === entry.by && gap(note) >= -5_000 && gap(note) <= CONTACT_ACTION_WINDOW && !inquiries.has(entry.parent))
			.sort(([a], [b]) => Math.abs(gap(a)) - Math.abs(gap(b)))[0];
		if (!note) continue;
		note[1].add(entry.parent);
		folded.add(entry);
	}
	return folded.size ? items.filter((item) => !folded.has(item)) : items;
}

/**
 * Edit / Delete on a staff note (ActivityFeed.astro), on the family page and the
 * Families sheet. Admins change any note, other staff only their own; inquiry notes
 * keep the same production-only write guard as adding one. No email.
 */
export function noteChangeActions(viewer: NoteActor, done: () => string, familyId?: string) {
	const outcome = (result: object) => 'error' in result ? { error: String(result.error) }
		: 'skipped' in result ? { error: 'Contact updates are available in production.' } : { redirect: done() };
	// On a family's own page, its family notes are the only ones in reach.
	const target = (form: FormData) => {
		const inquiry = form.get('source') === 'inquiry';
		return { id: String(form.get('id') || ''), parent: !inquiry && familyId ? familyId : String(form.get('parent') || ''), inquiry };
	};
	return {
		'note-edit': async (form: FormData) => {
			const { id, parent, inquiry } = target(form), note = String(form.get('note') || '');
			return outcome(inquiry ? await editIncomingNote({ id, inquiryId: parent, note, actor: viewer }) : await editFamilyNote({ id, familyId: parent, note, actor: viewer }));
		},
		'note-delete': async (form: FormData) => {
			const { id, parent, inquiry } = target(form);
			return outcome(inquiry ? await deleteIncomingNote({ id, inquiryId: parent, actor: viewer }) : await deleteFamilyNote({ id, familyId: parent, actor: viewer }));
		},
	};
}

export type DirectoryFamily = {
	/** Account id, else the newest inquiry id, else `u:<email>`. Any record id finds the family. */
	key: string;
	account: FamilyAccount | null;
	name: string;
	emails: string[];
	phone: string;
	stage: Stage;
	children: string[];
	tour: string;
	inquiries: IncomingRow[];
	applications: Application[];
	updates: { email: string; createdAt: string; source: string }[];
	firstAt: string;
	lastAt: string;
	followUp: FollowUp;
	/** Has anyone contacted them (contact-status.ts): separate from the pipeline stage. */
	contact: ContactStatus;
	/** Confirmed contact only (contact.state 'contacted'), never an opened email. */
	contactedAt: string | null;
	contactedBy: string | null;
	/** Only old inquiries, no account: hidden unless the date filter is "All time". */
	priorYear: boolean;
	/** An inquiry says they're already a family (Formaloo's "Family in ClassReach", or a guardian's email). */
	alreadyFamily: boolean;
};

export function buildDirectory(accounts: FamilyAccount[], inquiries: IncomingRow[], signups: { email: string; createdAt: string; source: string }[], now = Date.now(), applications: Application[] = [], evidence = noContactEvidence()): DirectoryFamily[] {
	type Draft = { account: FamilyAccount | null; emails: Set<string>; inquiries: IncomingRow[]; updates: typeof signups; applications: Application[] };
	const byEmail = new Map<string, Draft>();
	const drafts: Draft[] = [];
	const draftFor = (email: string) => {
		const key = email.trim().toLowerCase();
		let draft = byEmail.get(key);
		if (!draft) { draft = { account: null, emails: new Set([key]), inquiries: [], updates: [], applications: [] }; drafts.push(draft); byEmail.set(key, draft); }
		return draft;
	};
	for (const account of accounts) {
		const draft: Draft = { account, emails: new Set(account.emails), inquiries: [], updates: [], applications: [] };
		drafts.push(draft);
		for (const email of account.emails) if (!byEmail.has(email)) byEmail.set(email, draft);
	}
	for (const row of inquiries) if (row.email) draftFor(row.email).inquiries.push(row);
	for (const row of signups) if (row.email) draftFor(row.email).updates.push(row);
	for (const row of applications) {
		const draft = (row.familyId && drafts.find((item) => item.account?.id === row.familyId)) || (row.email ? draftFor(row.email) : null);
		draft?.applications.push(row);
	}

	return drafts.map(({ account, emails, inquiries: recorded, updates, applications: apps }) => {
		const contact = familyContact({ accountId: account?.id, emails: [...emails], inquiries: recorded }, evidence);
		const own = recorded.map((row) => withTrueContact(row, evidence));
		own.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
		const named = own.find((row) => row.name);
		const roles = account?.roles ?? [];
		const real = own.filter((row) => row.contactType !== 'newsletter' && !isPlaceholderInquiry(row));
		// Enrolled: a guardian account, or Formaloo's separate Enrollment Status says so.
		const enrolledInFormaloo = own.some((row) => (row.details as { enrollmentStatus?: string })?.enrollmentStatus === 'Enrolled')
			|| apps.some((app) => (app.answers as { enrollmentStatus?: string })?.enrollmentStatus === 'Enrolled');
		// The newest open application sets the stage (the same one the next step acts on).
		const openApp = apps.filter((app) => app.status !== 'withdrawn' && app.status !== 'declined').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
		// Staff with nothing of a family's own (no application, tour or real inquiry) aren't in the pipeline.
		const staffOnly = roles.some((role) => STAFF_ROLES.has(role)) && !apps.length && !real.length && !account?.tour && !account?.tourId;
		const stage: Stage = account?.enrolled || roles.includes('guardian') || enrolledInFormaloo ? 'enrolled'
			: openApp ? APP_STAGE[openApp.status] ?? 'requested'
			: staffOnly ? 'staff'
			: account?.tour.startsWith('Booked') || real.some((row) => row.contactType === 'visit' && row.status === 'confirmed') ? 'tour'
			// A record staff started (a tour for an email-only family) isn't an account until they sign in.
			: account && (account.claimed !== false || (!real.length && !updates.length)) ? 'account'
			: real.length ? 'inquired' : 'updates';
		const asked = own.filter((row) => !isPlaceholderInquiry(row));
		const open = asked.filter((row) => row.status === 'new');
		const followUp: FollowUp = open.some((row) => !row.contactedAt && now - Date.parse(row.createdAt) >= 14 * DAY) ? 'overdue'
			: open.length ? 'new' : (asked[0]?.status as FollowUp | undefined) ?? '';
		// A family known only from an application (its inquiry since removed) still has a date.
		const times = [account?.createdAt, account?.lastSignInAt, ...own.map((row) => row.createdAt), ...updates.map((row) => row.createdAt), ...apps.map((app) => app.submittedAt)]
			.filter((value): value is string => !!value).map((value) => Date.parse(value)).filter(Number.isFinite);
		const email = account?.email.toLowerCase() ?? [...emails][0];
		return {
			key: account?.id ?? own[0]?.id ?? `u:${email}`,
			account,
			name: account?.householdName || account?.name || named?.name || '',
			emails: [email, ...[...emails].filter((other) => other !== email)],
			phone: account?.phone || own.find((row) => row.phone)?.phone || '',
			stage,
			children: account?.children ?? [],
			tour: account?.tour ?? '',
			inquiries: own,
			applications: apps,
			updates,
			firstAt: new Date(Math.min(...times)).toISOString(),
			lastAt: new Date(Math.max(...times)).toISOString(),
			followUp,
			contact,
			contactedAt: contact.state === 'contacted' ? contact.at : null,
			contactedBy: contact.state === 'contacted' ? contact.by || null : null,
			priorYear: !account && own.length > 0 && own.every((row) => row.priorYear),
			alreadyFamily: own.some((row) => row.alreadyFamily),
		};
	}).sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
}

/** "12/28/2026 · Michelle": when they were contacted (or an email was opened) and by whom, as far as it's known. */
export const contactDetail = (contact: ContactStatus) => [contact.at && incomingDate(contact.at), feedActor(contact.by)].filter(Boolean).join(' · ');
/** What Mark contacted marks: every inquiry not confirmed contacted, whatever its status, and any still open. */
export const unconfirmedInquiries = (row: Pick<DirectoryFamily, 'inquiries'>) => row.inquiries.filter((inquiry) => inquiry.status === 'new' || !inquiry.contactedAt).map((inquiry) => inquiry.id);

/**
 * The Families list's Contact filter. "Not contacted" is everyone still waiting to be contacted,
 * so it includes families where an email was opened but not confirmed sent.
 */
export const CONTACT_FILTERS = [
	{ value: 'not-contacted', label: 'Not contacted', states: ['none', 'opened'] },
	{ value: 'opened', label: contactStateLabel('opened'), states: ['opened'] },
	{ value: 'contacted', label: contactStateLabel('contacted'), states: ['contacted'] },
] as const;
export type ContactFilter = (typeof CONTACT_FILTERS)[number]['value'];
export const matchesContact = (row: Pick<DirectoryFamily, 'contact'>, filter: ContactFilter) =>
	(CONTACT_FILTERS.find((item) => item.value === filter)!.states as readonly string[]).includes(row.contact.state);

/**
 * Removed from the list (soft delete, Families → Remove) and nothing new since.
 * New activity (an inquiry, an updates sign-up, an application, an account)
 * brings a family back. Signing in doesn't: automated checks sign in all the time.
 */
export function isHidden(row: DirectoryFamily, hidden: Map<string, string>): boolean {
	const at = [row.account?.id ?? '', ...row.emails].map((key) => hidden.get(key.toLowerCase())).filter((value): value is string => !!value).map(Date.parse);
	if (!at.length) return false;
	const activity = [row.account?.createdAt, ...row.inquiries.map((item) => item.createdAt), ...row.updates.map((item) => item.createdAt), ...row.applications.map((app) => app.submittedAt)]
		.filter((value): value is string => !!value).map(Date.parse).filter(Number.isFinite);
	return Math.max(0, ...activity) <= Math.max(...at);
}

/** Next-step buttons (lib/next-step.ts), shared by the Families list and a family's page. */
export function nextStepActions(Astro: AstroGlobal, by: string) {
	return {
		'app-status': async (form: FormData) => {
			const outcome = await setApplicationStatus(String(form.get('id') || ''), String(form.get('status') || ''), by);
			if (!outcome.ok) return { error: outcome.error };
			// The family's open inquiries are answered by this (contact updates only save in production).
			for (const id of form.getAll('inquiry').map(String)) await markContacted(id, by);
			return { redirect: Astro.url.pathname + Astro.url.search };
		},
		'resend-classreach': async (form: FormData) => {
			const outcome = await resendClassReachLink(String(form.get('id') || ''), by);
			return outcome.ok ? { redirect: Astro.url.pathname + Astro.url.search } : { error: outcome.error };
		},
		// A teaching inquiry becomes a Hiring candidate (not emailed), and the inquiry is closed as handled.
		'to-hiring': async (form: FormData) => {
			const [inquiry] = (await listIncoming()).filter((row) => row.id === String(form.get('id') || ''));
			if (!inquiry) return { error: 'That inquiry is gone.' };
			const created = await createTeacherApplication({ name: inquiry.name || inquiry.email, email: inquiry.email, phone: inquiry.phone, statement: inquiry.message, quiet: true, by });
			if (!created.ok) return { error: created.error };
			await markContacted(inquiry.id, by);
			return { redirect: Astro.url.pathname + Astro.url.search };
		},
	};
}

/**
 * The Mark as enrolled sheet's form (EnrollSheet.astro): the checked children
 * with their grades, an optional new child, and the school year. No email.
 */
export async function markEnrolledFrom(Astro: AstroGlobal, form: FormData, by: string) {
	const children = form.getAll('child').map(String).map((id) => ({ id, grade: String(form.get(`grade-${id}`) || '') }));
	return markFamilyEnrolled({
		familyId: String(form.get('family') || ''), schoolYear: String(form.get('year') || ''), children,
		added: [{ name: String(form.get('new-name') || ''), grade: String(form.get('new-grade') || '') }],
		by, roles: Astro.locals.roles ?? [],
	});
}

/**
 * The Add child / Edit child sheet's form (ChildSheet.astro), on the family page
 * and the Families sheet: a prospective family's child by hand. No email.
 */
export type ChildDraft = { id: string; first: string; last: string; grade: string; schoolYear: string };
export const childDraftFrom = (form: FormData): ChildDraft => ({
	id: String(form.get('id') || ''), first: String(form.get('first') || ''), last: String(form.get('last') || ''),
	grade: String(form.get('grade') || ''), schoolYear: String(form.get('year') || ''),
});
export async function saveProspectChildFrom(Astro: AstroGlobal, form: FormData, familyId: string, by: string) {
	const draft = childDraftFrom(form);
	return saveProspectChild({
		familyId, id: draft.id || undefined, name: `${draft.first} ${draft.last}`, grade: draft.grade, schoolYear: draft.schoolYear,
		by, roles: Astro.locals.roles ?? [],
	});
}
/**
 * The Families sheet's child form with Status "Enrolled" (ChildForm.astro, `enroll-child`): enrolls that
 * one child for the school year (markFamilyEnrolled, as Mark as enrolled does), and the family with them.
 * A child already on file keeps what was typed (name, grade) first; a new one is added as a student. No email.
 */
export async function enrollChildFrom(Astro: AstroGlobal, form: FormData, by: string) {
	const draft = childDraftFrom(form), familyId = String(form.get('family') || '');
	if (draft.id) {
		const saved = await saveProspectChildFrom(Astro, form, familyId, by);
		if (!saved.ok) return saved;
	}
	return markFamilyEnrolled({
		familyId, schoolYear: draft.schoolYear,
		children: draft.id ? [{ id: draft.id, grade: draft.grade }] : [],
		added: draft.id ? [] : [{ name: `${draft.first} ${draft.last}`.trim(), grade: draft.grade }],
		by, roles: Astro.locals.roles ?? [],
	});
}
export async function removeProspectChildFrom(Astro: AstroGlobal, form: FormData, familyId: string, by: string) {
	return removeProspectChild({ familyId, id: String(form.get('id') || ''), by, roles: Astro.locals.roles ?? [] });
}

/**
 * What the child form shows: the child being edited (or a new one), with what was typed on an error.
 * enrolling: Status is Enrolled, which takes only this school year or next (years, either order), so a
 * child on file for a past year starts from this one.
 */
export function childSheetView(child: ProspectChild | null, draft: ChildDraft | null, years: string[], enrolling = false) {
	const [first = '', ...rest] = (child?.firstName ?? '').split(' ');
	const own = draft?.schoolYear || child?.schoolYear || years[0];
	const schoolYear = enrolling && !draft && !years.includes(own) ? [...years].sort()[0] : own;
	return {
		id: child?.id ?? '', name: child?.firstName ?? '',
		first: draft ? draft.first : first, last: draft ? draft.last : rest.join(' '),
		grade: enrollmentGrade(draft ? draft.grade : child?.grade ?? ''),
		schoolYear, years: years.includes(schoolYear) ? years : [...years, schoolYear],
	};
}
export type ChildSheetView = ReturnType<typeof childSheetView>;

/** "Kindergarten", "Grade 4"; a grade we can't read (a sentence typed into an inquiry) is left off, unless it's short. */
export const gradeText = (grade: string) => { const value = enrollmentGrade(grade); return value === 'K' ? 'Kindergarten' : value ? `Grade ${value}` : grade.length <= 12 ? grade : ''; };
/** Where a child stands, for the Families sheet's Children row: "Grade 4 · Enrolled 2026–27", "Kindergarten · Prospective 2027–28". */
export const childStatus = (kid: { grade: string; schoolYear: string; enrolled: boolean }) =>
	[gradeText(kid.grade), `${kid.enrolled ? 'Enrolled' : 'Prospective'} ${kid.schoolYear}`.trim()].filter(Boolean).join(' · ');

/** Each family's booked interview (latest), by family id. */
export async function interviewDates(): Promise<Map<string, { date: string; when: string }>> {
	return new Map((await db()`
		select distinct on (h.family_id) h.family_id, s.slot_date::text as day from tour_holds h join tour_slots s on s.id = h.slot_id
		where s.slot_type = 'interview' and h.status <> 'cancelled' and h.family_id is not null order by h.family_id, s.slot_date desc`)
		.map((row) => [String(row.family_id), { date: String(row.day), when: formatChicago(`${row.day}T17:00:00Z`, false) }]));
}

/** A family's open tour request (waiting on a time, or on their answer to ours), with what they asked for; else null. */
export async function openTourAsk(row: DirectoryFamily | null) {
	if (!row?.account?.tourId || !/^Time (requested|proposed)/.test(row.tour)) return null;
	const request = await getTourRequest(row.account.tourId);
	return request && (request.state === 'request' || request.state === 'proposed') ? request : null;
}

export const findFamily = (rows: DirectoryFamily[], key: string | null) => key
	? rows.find((row) => row.key === key || row.account?.id === key || row.inquiries.some((inquiry) => inquiry.id === key)) ?? null
	: null;

export async function loadFamilyDirectory(Astro: AstroGlobal, family: NonNullable<AstroGlobal['locals']['family']>) {
	const csrf = csrfToken(Astro.cookies, Astro.url.protocol === 'https:');
	const base = new URL(Astro.url); for (const key of ['family', 'tour', 'tour-sent', 'enroll', 'enrolled', 'child', 'child-saved', 'child-removed']) base.searchParams.delete(key);
	const closeUrl = base.pathname + base.search;
	const by = Astro.locals.sessionEmail || family.email || family.name;
	const saved = <T extends object>(result: T | { error: string } | { skipped: string }) =>
		'error' in result ? { error: result.error } : 'skipped' in result ? { error: 'Contact updates are available in production.' } : { redirect: closeUrl };
	const tourDraft: Record<string, string> = {};
	let childDraft = null as ChildDraft | null, childFailed = false, childEnrolling = false;
	const viewer: NoteActor = { email: by, roles: Astro.locals.roles ?? [] };
	const result = await runActions(Astro, boardActions(Astro.locals.roles ?? [], {
		...noteChangeActions(viewer, () => Astro.url.pathname + Astro.url.search),
		...contactedActions(Astro, by, () => Astro.url.pathname + Astro.url.search),
		'email-account': async (form) => saved(await markProspectEmailed(String(form.get('id') || ''), by)),
		emailed: async (form) => saved(await markContacted(String(form.get('id') || ''), by, 'emailed')),
		// Notes keep the sheet open: back to the same URL, which still has ?family=.
		// Account families keep notes on the family; email-only families on their inquiry.
		note: async (form) => {
			const note = String(form.get('note') || '');
			const outcome = saved(form.get('family') ? await addFamilyNote(String(form.get('family')), by, note) : await addIncomingNote(String(form.get('id') || ''), by, note));
			return 'error' in outcome ? outcome : { redirect: Astro.url.pathname + Astro.url.search };
		},
		...nextStepActions(Astro, by),
		// Mark as enrolled: the family moves to the Enrolled tab, its sheet still open.
		'mark-enrolled': async (form) => {
			const outcome = await markEnrolledFrom(Astro, form, by);
			if (!outcome.ok) return { error: outcome.error };
			return { redirect: `/admin/families?${new URLSearchParams({ tab: 'enrolled', family: String(form.get('family')), enrolled: outcome.warnings.join(' ') || '1' })}` };
		},
		// Add child / Edit child (?family=…&child=new|<id>): back to the family's sheet, no email.
		child: async (form) => {
			childDraft = childDraftFrom(form); childFailed = true;
			const outcome = await saveProspectChildFrom(Astro, form, String(form.get('family') || ''), by);
			return outcome.ok ? { redirect: withParams(Astro.url, { child: '', 'child-saved': '1' }) } : { error: outcome.error };
		},
		// The same form with Status "Enrolled": that child (and the family) to Enrolled, as Mark as enrolled lands.
		'enroll-child': async (form) => {
			childDraft = childDraftFrom(form); childFailed = true; childEnrolling = true;
			const outcome = await enrollChildFrom(Astro, form, by);
			if (!outcome.ok) return { error: outcome.error };
			return { redirect: `/admin/families?${new URLSearchParams({ tab: 'enrolled', family: String(form.get('family')), enrolled: ('warnings' in outcome ? outcome.warnings.join(' ') : '') || '1' })}` };
		},
		'remove-child': async (form) => {
			childFailed = true;
			const outcome = await removeProspectChildFrom(Astro, form, String(form.get('family') || ''), by);
			return outcome.ok ? { redirect: withParams(Astro.url, { child: '', 'child-removed': '1' }) } : { error: outcome.error };
		},
		// The family's tour request sheet (?family=…&tour=1): back to their sheet after.
		// A family that already has a tour sees it (exists) instead of starting another.
		...tourRequestActions((sent, familyId) => withParams(Astro.url, { tour: sent === 'exists' ? '1' : '', 'tour-sent': sent, ...(familyId ? { family: familyId } : {}) }), tourDraft, by),
		// Marks every open inquiry of the family at once.
		contacted: async (form) => {
			for (const id of form.getAll('id').map(String)) {
				const outcome = saved(await markContacted(id, by));
				if ('error' in outcome) return outcome;
			}
			return { redirect: closeUrl };
		},
	}, '/admin/families'));
	if ('redirect' in result) return Astro.redirect(result.redirect, result.status);

	await syncApplications();
	const [accounts, inquiries, requests, applications, { signups, hidden, evidence }] = await Promise.all([listFamilyAccounts(), listIncoming(), listJoinRequests(), listApplications(), loadDirectoryHistory()]);
	const joining = new Set(requests.flatMap((request) => [request.fromFamilyId, request.toFamilyId]));
	const now = Date.now();
	const rows = buildDirectory(accounts, inquiries, signups, now, applications, evidence).filter((row) => !isHidden(row, hidden));
	// Each family's milestone and next step need its booked interview (if any).
	const interviews = await interviewDates();
	const interviewOf = (row: DirectoryFamily) => row.account ? interviews.get(row.account.id) ?? null : null;
	const steps = new Map<string, NextStep>(rows.map((row) => [row.key, nextStep(row, interviewOf(row), now)]));
	const milestones = new Map<string, Milestone>(rows.map((row) => [row.key, milestone(row, interviewOf(row))]));

	const params = Astro.url.searchParams;
	const pick = <T extends string>(key: string, allowed: readonly T[]) => (allowed as readonly string[]).includes(params.get(key) || '') ? params.get(key) as T : '';
	const tab = pick('tab', ['enrolled', 'prospects'] as const) || 'all';
	const status = pick('status', MILESTONES.map((item) => item.value));
	const filter = pick('filter', [...FOLLOW_UPS.map((item) => item.value), 'none'] as const);
	const contact = pick('contact', CONTACT_FILTERS.map((item) => item.value));
	const activity = pick('activity', ['7', '30', '90', 'all'] as const);
	const q = (params.get('q') || '').trim().toLowerCase();

	// The tab and date range: what the Status and Contact filters count.
	const scoped = rows.filter((row) => {
		if (tab === 'prospects' && !isProspect(row)) return false;
		if (tab === 'enrolled' && row.stage !== 'enrolled') return false;
		if (activity !== 'all' && row.priorYear) return false;
		return !(activity && activity !== 'all' && now - Date.parse(row.lastAt) > Number(activity) * DAY);
	});
	const visible = scoped.filter((row) => {
		if (status && milestones.get(row.key)!.value !== status) return false;
		if (contact && !matchesContact(row, contact)) return false;
		if (filter === 'none' ? row.followUp !== '' : filter && row.followUp !== filter) return false;
		return !q || searchText(row).includes(q);
	});

	// Legacy links (/admin/prospects?contact=<inquiry id>) land here as ?family=<id>.
	const selected = findFamily(rows, params.get('family'));
	const focus = selected?.inquiries.find((row) => row.status === 'new') ?? selected?.inquiries[0] ?? null;
	const feed = selected ? await familyFeed(selected, viewer) : [];
	// "Propose a time" / "Change time" on the family's next step opens their tour request in place of the sheet.
	// A family with no tour gets a new one (Propose a tour time).
	// ?tour=<id> (the Calendar's requests that need a time) opens that one, if it's theirs, even with a booked tour too.
	const tourParam = params.get('tour') ?? '';
	const tourId = tourParam === '1' ? selected?.account?.tourId : selected?.account ? tourParam : null;
	const foundTour = tourId ? await getTourRequest(tourId) : null;
	const tourRequest = tourId ? (foundTour?.familyId === selected?.account?.id ? foundTour : null)
		: tourParam === '1' && selected && canProposeTour(selected) ? await newTour(selected) : null;
	// What the family asked for (days, time of day, who's coming, their note): shown under "Tour requested" on their sheet.
	const askedTour = !tourRequest ? await openTourAsk(selected) : null;
	// A prospective family's children by hand: listed in the sheet, ?child=new adds one, ?child=<id> edits one (in place, under the Children row).
	// Its Status choice enrolls the child; the accepted step's "Mark as enrolled" (?enroll=1) opens it set to Enrolled, on the first child.
	// Needs a portal account to hold the children.
	const prospect = selected?.account && selected.stage !== 'enrolled' ? selected.account : null;
	const kids = prospect ? (await listProspectChildren(prospect.id)).children : [];
	const enrollParam = !!prospect && params.get('enroll') === '1';
	const childParam = prospect ? params.get('child') || (enrollParam ? kids[0]?.id ?? 'new' : null) : null;
	childEnrolling ||= enrollParam && !childFailed;
	// An enrolled family's children, read-only on the sheet: name, grade, the year, and whether they're a student
	// (enrolling one child enrolls the family; a sibling still on file as prospective stays so).
	const students = selected?.account && selected.stage === 'enrolled'
		? (await db()`select id, name, grade, school_year, kind from children where kind in ('student', 'prospective') and family_id = ${selected.account.id} order by kind desc, position, name`)
			.map((row) => ({ id: String(row.id), name: String(row.name), grade: String(row.grade ?? ''), schoolYear: String(row.school_year ?? ''), enrolled: row.kind === 'student' }))
		: [];
	const editingChild = childParam && childParam !== 'new' ? kids.find((kid) => kid.id === childParam) ?? null : null;
	const childSheet = childParam === 'new' || editingChild ? childSheetView(editingChild, childDraft, prospectChildYears(), childEnrolling) : null;
	const href = (changes: Record<string, string>) => {
		const url = new URL(base);
		for (const [key, value] of Object.entries(changes)) value ? url.searchParams.set(key, value) : url.searchParams.delete(key);
		return url.pathname + url.search;
	};
	return {
		csrf, error: result.error, by, tab, status, contact, filter, activity, q,
		visible, selected, focus, feed, href, closeUrl, joining, tourRequest, tourParam, askedTour, tourDraft, kids, students, childSheet, editingChild, childDraft, childEnrolling, enrollParam,
		stepOf: (row: DirectoryFamily) => steps.get(row.key)!,
		milestoneOf: (row: DirectoryFamily) => milestones.get(row.key)!,
		// The Status filter: each milestone with how many families on this tab and date range are at it.
		statusCounts: MILESTONES.map((item) => ({ value: item.value, label: item.label, count: scoped.filter((row) => milestones.get(row.key)!.value === item.value).length })),
		contactCounts: CONTACT_FILTERS.map((item) => ({ value: item.value, label: item.label, count: scoped.filter((row) => matchesContact(row, item.value)).length })),
		contactedLabel: contactDetail({ state: 'opened', at: new Date().toISOString(), by }),
		exportResponse: () => csvResponse('families.csv', toCsv(visible.map((row) => ({
			name: row.name, emails: row.emails.join(' '), phone: row.phone, status: milestones.get(row.key)!.label,
			children: row.children.join(', '), followUp: followUpLabel(row.followUp), lastActivity: formatChicago(row.lastAt, false),
			contact: contactStateLabel(row.contact.state), contactDetail: contactDetail(row.contact),
		})), [
			{ key: 'name', label: 'Name' }, { key: 'emails', label: 'Emails' }, { key: 'phone', label: 'Phone' },
			{ key: 'status', label: 'Status' }, { key: 'contact', label: 'Contact' }, { key: 'contactDetail', label: 'Contact date and by' }, { key: 'children', label: 'Children' }, { key: 'followUp', label: 'Follow-up' },
			{ key: 'lastActivity', label: 'Last activity' },
		])),
	};
}

export const searchText = (row: DirectoryFamily) => `${row.name} ${row.emails.join(' ')} ${row.children.join(' ')}`.toLowerCase();

export type FamilyDirectoryView = Exclude<Awaited<ReturnType<typeof loadFamilyDirectory>>, Response>;

/**
 * Mark contacted (ActivityFeed's note box): adds "Contacted by <name> on <date>", then whatever was
 * typed, to the family's notes (or the inquiry's, while it is only an inquiry) and marks its inquiries
 * not yet confirmed contacted (unconfirmedInquiries). The note alone counts for a family with none. A contact is a note with a fact attached: Edit and Delete work as usual. No email.
 */
export function contactedActions(Astro: AstroGlobal, by: string, done: () => string) {
	return {
		'contacted-note': async (form: FormData) => {
			const name = await boardMemberName(by) || Astro.locals.family?.name || feedActor(by);
			const typed = String(form.get('note') || '').trim();
			const note = typed ? `${contactedNote(name)} · ${typed}` : contactedNote(name), familyId = String(form.get('family') || ''), inquiryId = String(form.get('id') || '');
			const added = familyId ? await addFamilyNote(familyId, by, note) : await addIncomingNote(inquiryId, by, note);
			if ('error' in added && added.error) return { error: String(added.error) };
			if ('skipped' in added) return { error: 'Contact updates are available in production.' };
			for (const id of new Set([...form.getAll('open').map(String), ...(inquiryId ? [inquiryId] : [])])) {
				const marked = await markContacted(id, by);
				if ('error' in marked) return { error: String(marked.error) };
			}
			return { redirect: done() };
		},
	};
}

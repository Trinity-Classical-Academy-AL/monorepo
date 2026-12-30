import { chicagoToday, incomingDate, isPlaceholderInquiry, type Application, type FamilyAccount, type IncomingRow } from '@tca/school';
import type { DirectoryFamily } from './pages/families.ts';

/**
 * The one thing the office should do next for a prospective family, worked out
 * from what the portal already knows: their inquiries, tour request, application
 * stage and interview booking. The family sheet shows it at the head of the Status
 * timeline, under the family's milestone (below) with its buttons.
 */
export type StepAction =
	| { kind: 'link'; label: string; href: string; external?: boolean }
	| { kind: 'post'; label: string; action: string; fields: Record<string, string | string[]>; confirm?: string; confirmYes?: string; danger?: boolean };
export type NextStep = {
	/** What kind of step this is (tests, the Families sheet's tour/enroll offers). */
	key: StepKey;
	/** The family's milestone label (milestone()), the same words as the header badge. */
	title: string;
	/** Facts only (the message, the children), else ''. */
	detail: string;
	tone: 'act' | 'wait' | 'done';
	primary?: StepAction;
	secondary?: StepAction;
	/** A second, unrelated open item's button (a teaching inquiry beside an admissions step). */
	extra?: StepAction;
	/** The inquiry this step is about: only it shows "Needs reply" on the timeline. */
	inquiryId?: string;
};
export type StepKey = 'reply' | 'propose' | 'invite' | 'decide' | 'review' | 'resend' | 'followup' | 'hiring' | 'waiting' | 'none';

/**
 * Where a family is in the pipeline: the last thing that happened (a tour, an
 * interview, an application step), not what to do next. The Families list tag,
 * the sheet's header badge and the head of its Status timeline all say this.
 * In pipeline order (the list's Status sort).
 */
export const MILESTONES = [
	{ value: 'staff', label: 'Staff', tone: 'quiet' },
	{ value: 'updates', label: 'Updates list', tone: 'quiet' },
	{ value: 'teaching', label: 'Teaching inquiry', tone: 'quiet' },
	{ value: 'withdrawn', label: 'Withdrawn', tone: 'quiet' },
	{ value: 'declined', label: 'Not approved', tone: 'quiet' },
	{ value: 'unfinished', label: 'Sign-up not finished', tone: 'quiet' },
	{ value: 'added', label: 'Added by staff', tone: 'active' },
	{ value: 'signed-up', label: 'Signed up', tone: 'active' },
	{ value: 'inquired', label: 'Inquired', tone: 'active' },
	{ value: 'tour-requested', label: 'Tour requested', tone: 'active' },
	{ value: 'tour-proposed', label: 'Tour proposed', tone: 'active' },
	{ value: 'tour-cancelled', label: 'Tour cancelled', tone: 'active' },
	{ value: 'tour-scheduled', label: 'Tour scheduled', tone: 'active' },
	{ value: 'toured', label: 'Toured', tone: 'active' },
	{ value: 'interview-requested', label: 'Interview requested', tone: 'active' },
	{ value: 'invited', label: 'Invited to interview', tone: 'active' },
	{ value: 'interview-scheduled', label: 'Interview scheduled', tone: 'active' },
	{ value: 'interviewed', label: 'Interviewed', tone: 'active' },
	{ value: 'approved', label: 'Approved', tone: 'active' },
	{ value: 'applied', label: 'Applied', tone: 'active' },
	{ value: 'accepted', label: 'Accepted', tone: 'active' },
	{ value: 'enrolled', label: 'Enrolled', tone: 'done' },
] as const;
export type MilestoneKey = (typeof MILESTONES)[number]['value'];
export type Milestone = (typeof MILESTONES)[number] & { rank: number };
const milestoneOf = (key: MilestoneKey): Milestone => { const rank = MILESTONES.findIndex((item) => item.value === key); return { ...MILESTONES[rank], rank }; };

export function milestone(row: DirectoryFamily, interview: { date: string; when: string } | null = null, today = chicagoToday()): Milestone {
	if (row.stage === 'enrolled') return milestoneOf('enrolled');
	if (row.stage === 'staff') return milestoneOf('staff');
	const app = openApp(row.applications);
	if (app) {
		if (app.status === 'interview') return milestoneOf(!interview ? 'invited' : interview.date < today ? 'interviewed' : 'interview-scheduled');
		return milestoneOf(({ approved: 'approved', application_submitted: 'applied', accepted: 'accepted' } as Record<string, MilestoneKey>)[app.status] ?? 'interview-requested');
	}
	const real = row.inquiries.filter((inquiry) => inquiry.contactType !== 'newsletter' && inquiry.status !== 'cancelled' && !isPlaceholderInquiry(inquiry));
	// An interview request not yet on an application (applications sync from it).
	if (!row.applications.length && real.some((inquiry) => inquiry.contactType === 'interview')) return milestoneOf('interview-requested');
	if (row.tour.startsWith('Booked')) return milestoneOf(row.account?.tourDate && row.account.tourDate < today ? 'toured' : 'tour-scheduled');
	if (row.tour === 'Time requested') return milestoneOf('tour-requested');
	if (row.tour.startsWith('Time proposed')) return milestoneOf('tour-proposed');
	if (row.tour.startsWith('Cancelled')) return milestoneOf('tour-cancelled');
	const visits = real.filter((inquiry) => inquiry.contactType === 'visit');
	if (visits.some((inquiry) => inquiry.status === 'confirmed')) return milestoneOf('tour-scheduled');
	if (visits.length) return milestoneOf('tour-requested');
	// A closed application, and nothing since.
	const closed = [...row.applications].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
	if (closed) return milestoneOf(closed.status === 'withdrawn' ? 'withdrawn' : 'declined');
	if (real.length && real.every((inquiry) => inquiry.contactType === 'teaching')) return milestoneOf('teaching');
	if (real.length) return milestoneOf('inquired');
	if (row.account) return milestoneOf(row.account.claimed !== false ? 'signed-up' : row.account.selfStarted ? 'unfinished' : 'added');
	return milestoneOf('updates');
}

/** How the account came to be, for a family's timeline. */
export const accountEntry = (account: Pick<FamilyAccount, 'claimed' | 'selfStarted'>, emailVerified?: boolean) =>
	account.claimed !== false ? { title: 'Created a portal account', preview: emailVerified === undefined ? '' : emailVerified ? 'Verified email' : 'Email not verified' }
		: account.selfStarted ? { title: 'Sign-up not finished', preview: 'Entered this email but hasn’t used the setup link' }
			: { title: 'Added by staff', preview: 'Hasn’t signed in yet' };

const DAY = 86400000;
const first = (name: string) => name.trim().split(/\s+/)[0] || 'there';
/** A starter reply the admin edits in their own email. */
const replyLink = (row: DirectoryFamily, followUp = false) => {
	const subject = followUp ? 'Following up from Trinity Classical Academy' : 'Thank you for reaching out to Trinity Classical Academy';
	const body = followUp
		? `Hi ${first(row.name)},\n\nI wanted to follow up on your interest in Trinity Classical Academy. Is there anything I can answer, or a time that works for a tour or a quick call?\n\n`
		: `Hi ${first(row.name)},\n\nThank you for reaching out to Trinity Classical Academy. \n\n`;
	return `mailto:${encodeURIComponent(row.emails[0])}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
};
/**
 * Staff can start a tour for a prospective family with none to change: no request,
 * proposed time, upcoming booking or upcoming cancelled tour (those open on the
 * tour sheet as they are). A past tour or an email-only family counts as none.
 */
export const canProposeTour = (row: DirectoryFamily) => row.stage !== 'enrolled' && row.stage !== 'staff' && !row.account?.tourId;
/** Opens the tour sheet on this page (?tour=1): a new tour when the family has none. */
const proposeTour: StepAction = { kind: 'link', label: 'Propose a tour time', href: '?tour=1' };
/** The step's own button already opens a new tour: the page needn't offer it again. */
export const stepProposesTour = (step: NextStep | null) => [step?.primary, step?.secondary].some((action) => action === proposeTour);
const openApp = (apps: Application[]) => apps.filter((app) => app.status !== 'declined' && app.status !== 'withdrawn').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];

/**
 * `interview`: the family's booked interview date (YYYY-MM-DD) and when, if any.
 * The step's title is always the family's milestone (the sheet's header badge says
 * the same); its detail holds the facts (a date, the message) and its buttons the action.
 */
export function nextStep(row: DirectoryFamily, interview: { date: string; when: string } | null = null, now = Date.now(), today = chicagoToday()): NextStep {
	const where = milestone(row, interview, today);
	const step = stepFor(row, where, interview, now, today);
	// A teaching inquiry beside an admissions step: moving it to Hiring stays one click away.
	const teaching = where.value === 'teaching' ? undefined : row.inquiries.find((inquiry) => inquiry.status === 'new' && inquiry.contactType === 'teaching');
	return { ...step, title: where.label, ...(teaching && row.stage !== 'enrolled' && row.stage !== 'staff' ? { extra: toHiring(teaching.id) } : {}) };
}
const toHiring = (id: string): StepAction => ({ kind: 'post', label: 'Move to Hiring', action: 'to-hiring', fields: { id }, confirm: 'Add them to Hiring as a candidate? They aren’t emailed.', confirmYes: 'Move to Hiring' });

type Draft = Omit<NextStep, 'title'>;
function stepFor(row: DirectoryFamily, where: Milestone, interview: { date: string; when: string } | null, now: number, today: string): Draft {
	// A mailto click never answers an inquiry (buildDirectory takes off stamps old clicks left), so it stays open here.
	// An account's placeholder inquiry holds only that click: the family wrote nothing to reply to.
	const open = row.inquiries.filter((inquiry) => inquiry.status === 'new' && !isPlaceholderInquiry(inquiry));
	const replied = { kind: 'post' as const, label: 'Mark replied', action: 'contacted', fields: { id: open.map((inquiry) => inquiry.id) } };

	// A teaching inquiry and nothing else: it belongs in Hiring.
	const teaching = open.find((inquiry) => inquiry.contactType === 'teaching');
	if (teaching && where.value === 'teaching') return { key: 'hiring', tone: 'act', inquiryId: teaching.id, detail: '', primary: toHiring(teaching.id) };

	if (row.stage === 'enrolled' || row.stage === 'staff') return { key: 'none', tone: 'done', detail: '' };

	const app = openApp(row.applications);
	if (app) {
		// Acting on the application answers the family's open inquiries too (an interview request is answered by the invitation).
		const status = (value: string, label: string, confirm?: string, danger = false): StepAction => ({ kind: 'post', label, action: 'app-status', fields: { id: app.id, status: value, inquiry: open.map((inquiry) => inquiry.id) }, confirm, confirmYes: label, danger });
		const resend: StepAction = { kind: 'post', label: 'Resend the link', action: 'resend-classreach', fields: { id: app.id }, confirm: 'Email them the ClassReach sign-up link again?', confirmYes: 'Resend' };
		if (app.status === 'accepted') return {
			key: 'resend', tone: 'wait',
			detail: 'Waiting for their ClassReach account.',
			// Marking enrolled is the step that moves them to Enrolled; resending emails the family again.
			primary: row.account ? { kind: 'link', label: 'Mark as enrolled', href: '?enroll=1' } : resend,
			secondary: row.account ? resend : undefined,
		};
		if (app.status === 'application_submitted') return {
			key: 'review', tone: 'act',
			detail: '',
			primary: { kind: 'link', label: 'Review application', href: `/admin/applications?app=${app.id}` },
		};
		if (app.status === 'approved') return {
			key: 'waiting', tone: 'wait',
			detail: app.fullApplication ? (app.fullApplication.status === 'draft' ? 'Full application started.' : 'Full application not started yet.') : 'No Full application form is published (Documents → Forms).',
			primary: { kind: 'link', label: 'Open application', href: `/admin/applications?app=${app.id}` },
		};
		if (app.status === 'interview') {
			if (interview && interview.date < today) return {
				key: 'decide', tone: 'act',
				detail: interview.when,
				primary: status('approved', 'Approve', 'Approve them? We email them the full application.'),
				secondary: status('declined', 'Not a fit', 'Mark them not approved? No email is sent. Contact them yourself.', true),
			};
			return { key: 'waiting', tone: 'wait', detail: interview ? interview.when : '' };
		}
		if (app.status === 'requested') return {
			key: 'invite', tone: 'act',
			detail: app.children.length ? `For ${app.children.map((child) => child.name).join(', ')}` : '',
			primary: status('interview', 'Invite to interview', 'Invite them to interview? We email them a link to pick a time.'),
			secondary: status('declined', 'Not a fit', 'Mark them not approved? No email is sent. Contact them yourself.', true),
		};
	}

	// The family's tour (requested, proposed, booked or cancelled): staff propose, book, move or cancel it from the tour sheet, opened on this page (?tour=1).
	const tourSheet = row.account?.tourId ? '?tour=1' : '/admin/calendar';
	const when = (prefix: RegExp) => row.tour.replace(prefix, '');
	if (row.tour === 'Time requested') return {
		key: 'propose', tone: 'act',
		detail: '',
		primary: { kind: 'link', label: 'Propose a time', href: tourSheet },
	};

	// We already proposed a time: the family accepts it on the Tour page. If they write back with another, staff change it here.
	if (row.tour.startsWith('Time proposed')) return {
		key: 'waiting', tone: 'wait',
		detail: when(/^Time proposed:?\s*/),
		primary: { kind: 'link', label: 'Change time', href: tourSheet },
	};

	if (open.length) {
		const newest = open[0];
		return {
			key: 'reply', tone: 'act', inquiryId: newest.id,
			detail: newest.message ? `“${newest.message.slice(0, 140)}${newest.message.length > 140 ? '…' : ''}”` : '',
			primary: { kind: 'link', label: 'Reply by email', href: replyLink(row), external: true },
			secondary: replied,
		};
	}

	// A booking whose day has passed: they toured. Another visit starts a new tour.
	if (row.tour.startsWith('Booked') && row.account?.tourDate && row.account.tourDate < today && canProposeTour(row)) return {
		key: 'none', tone: 'done', detail: when(/^Booked\s*/),
		secondary: proposeTour,
	};

	if (row.tour.startsWith('Booked')) return {
		key: 'waiting', tone: 'wait', detail: when(/^Booked\s*/),
		...(row.account?.tourId ? { primary: { kind: 'link', label: 'Change time', href: '?tour=1' } } : {}),
	};

	// Their upcoming tour was cancelled: set it up again if they still want to visit (they can also book one themselves).
	if (row.tour.startsWith('Cancelled') && row.account?.tourId) return {
		key: 'waiting', tone: 'wait',
		detail: when(/^Cancelled:?\s*/),
		primary: { kind: 'link', label: 'Propose a time', href: '?tour=1' },
	};

	const last = row.inquiries.filter((inquiry: IncomingRow) => inquiry.contactedAt).sort((a, b) => Date.parse(b.contactedAt!) - Date.parse(a.contactedAt!))[0];
	if (last && row.stage !== 'updates' && now - Date.parse(last.contactedAt!) >= 14 * DAY && now - Date.parse(row.lastAt) >= 14 * DAY) return {
		key: 'followup', tone: 'act',
		detail: `No reply since ${incomingDate(last.contactedAt!)}`,
		primary: { kind: 'link', label: 'Follow up', href: replyLink(row, true), external: true },
		secondary: { kind: 'post', label: 'Mark followed up', action: 'contacted', fields: { id: last.id } },
	};

	// Nothing waits on the office, but staff can still invite them to tour.
	return { key: 'none', tone: 'done', detail: '', ...(canProposeTour(row) ? { secondary: proposeTour } : {}) };
}

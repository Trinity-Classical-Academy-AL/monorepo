/**
 * Every email the portal sends that isn't a catalog template (email-catalog.ts):
 * staff alerts, previews and a few older direct sends. Each one is logged under
 * its key in email_log so Developer → Emails → Audit log can say what went out.
 * Add a key here before sending something new; the type makes the key required.
 */
export const STAFF_ALERTS = {
	'staff.inquiry': 'New inquiry (staff alert)',
	'staff.interview-request': 'New interview request (staff alert)',
	'staff.interest-note': 'New interest note (staff alert)',
	'staff.tour-request': 'New tour request (staff alert)',
	'staff.tour-time-request': 'Tour request: propose a time (staff alert)',
	'staff.tour-booked': 'Tour booked (staff alert)',
	'staff.interview-booked': 'Interview booked (staff alert)',
	'staff.booking-cancelled': 'Tour or interview cancelled (staff alert)',
	'staff.tour-booking-legacy': 'Tour date booked (staff alert, legacy)',
	'staff.rsvp-new': 'New RSVP (staff alert)',
	'staff.rsvp-changed': 'RSVP changed (staff alert)',
	'staff.family-question': 'Family question (staff alert)',
	'staff.families-combine': 'Enrolled families asked to combine (staff alert)',
	'staff.hiring-applied': 'Teacher application (staff alert)',
	'staff.hiring-full-application': 'Teacher full application (staff alert)',
	'staff.hiring-withdrew': 'Teacher application withdrawn (staff alert)',
	'staff.classreach-failed': 'ClassReach sync failed (staff alert)',
	'staff.classreach-recovered': 'ClassReach sync recovered (staff alert)',
} as const;
export type StaffAlertKind = keyof typeof STAFF_ALERTS;

export const DIRECT_EMAILS = {
	'feedback.new': 'New portal feedback (to the portal’s owner)',
	'staff.digest': 'Incoming contacts digest',
	'board.oncall-interview': 'Interview request (to the on-call board member)',
	'board.daily-summary': 'Daily summary (to the on-call board member)',
	'board.invite': 'Board invite (to a new board member)',
	'announcement.preview': 'Announcement preview (to admins)',
	'family.join-asked': 'Asked to join your family',
	'family.join-invited': 'Invited to join a family',
	'access.admin-granted': 'Admin access added (legacy invite)',
	'access.admin-invited': 'Invited to the portal as admin (legacy invite)',
	'tour.booked-legacy': 'Tour date booked (legacy)',
} as const;
export type DirectEmailKind = keyof typeof DIRECT_EMAILS;

/** Developer → Emails "Send me a test" sends log under `test:<catalog key>`. */
export const TEST_PREFIX = 'test:';
/** Rows logged before every send carried a key. */
export const UNLABELED = 'Unlabeled (legacy)';

const KINDS: Record<string, string> = { ...STAFF_ALERTS, ...DIRECT_EMAILS };

/** A readable name for a logged key, given the catalog's names (key → name). */
export function emailKindLabel(key: string, catalog: Record<string, string>): string {
	if (!key) return UNLABELED;
	if (key.startsWith(TEST_PREFIX)) {
		const inner = key.slice(TEST_PREFIX.length);
		return `Test send · ${catalog[inner] ?? KINDS[inner] ?? inner}`;
	}
	return catalog[key] ?? KINDS[key] ?? key;
}

/** Keys known outside the catalog (for tests and the template filter). */
export function directEmailKeys(): string[] {
	return Object.keys(KINDS);
}

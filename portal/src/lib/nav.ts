/**
 * The portal's sidebar: areas (Family, Teacher, Admin, Finance, Developer), the tabs in each,
 * and the tools that belong to no area (Messages). Pure, so the layout and the tests share it.
 *
 * The active area is never inferred from a URL prefix alone. Some pages are shared between
 * areas (a written document's review workspace, /staff/documents/<slug>, and the reader at
 * /documents belong to Teacher, Admin and Family alike; Messages, Settings
 * and the like belong to every area), so the layout resolves the area from which sections
 * claim the page plus a hint: the area the person was last in (or the area of the link they
 * clicked), kept in the AREA_COOKIE cookie by portal-shell.ts.
 */
export type AreaKey = 'family' | 'staff' | 'admin' | 'finance' | 'developer';
export type NavItem = { href: string; label: string; icon: string; match?: string[]; badge?: string[] };
export type NavSection = { key: AreaKey; label: string; items: NavItem[] };
export type NavInput = { roles: readonly string[]; applying?: boolean; teaching?: boolean };

/** The area hint: a browser-session cookie the shell writes on every page and on every sidebar click. */
export const AREA_COOKIE = 'portal_area';
export const AREA_KEYS: readonly AreaKey[] = ['family', 'staff', 'admin', 'finance', 'developer'];
export const isAreaKey = (value: unknown): value is AreaKey => typeof value === 'string' && (AREA_KEYS as readonly string[]).includes(value);

/** Sidebar: Family for everyone (its pages follow the household's stage), then Teacher, Admin, Finance and Developer as the person has them. */
export function navSections({ roles, applying = false, teaching = false }: NavInput): NavSection[] {
	const has = (role: string) => roles.includes(role);
	const student = has('student'), guardian = has('guardian'), staff = has('staff');
	// A teaching application in progress: Teaching in the Family section until they're hired.
	const teachItem: NavItem[] = !staff && teaching ? [{ href: '/teaching', label: 'Teaching', icon: 'application' }] : [];
	const family: NavItem[] = student ? [{ href: '/s', label: 'My classes', icon: 'student' }] : guardian ? [
		{ href: '/g', label: 'Home', icon: 'home' }, { href: '/g/students', label: 'Students', icon: 'student' }, { href: '/g/calendar', label: 'Calendar', icon: 'calendar' },
		{ href: '/g/announcements', label: 'Announcements', icon: 'announcement', badge: ['/g/announcements'] }, { href: '/documents', label: 'Documents', icon: 'document-lines', match: ['/g/documents'] },
		{ href: '/g/forms', label: 'To do', icon: 'edit' }, { href: '/billing', label: 'Billing', icon: 'document' },
		...(applying ? [{ href: '/applications', label: 'Apply', icon: 'application' }] : []), ...teachItem,
	] : [
		{ href: '/home', label: 'Home', icon: 'home' }, { href: '/tour', label: 'Request a tour', icon: 'map-pin' }, { href: '/events', label: 'Events', icon: 'star' }, { href: '/applications', label: 'Apply', icon: 'application' }, ...teachItem,
	];
	return [
		{ key: 'family', label: 'Family', items: family },
		...(staff ? [{ key: 'staff' as const, label: 'Teacher', items: [
			{ href: '/staff', label: 'Students', icon: 'families' }, { href: '/staff/attendance', label: 'Attendance', icon: 'check' }, { href: '/staff/classes', label: 'Classes', icon: 'document-lines' },
			{ href: '/staff/report-cards', label: 'Report cards', icon: 'document' },
			// What staff read (/documents, filtered by role), with the review workspace (/staff/documents) under it.
			{ href: '/documents', label: 'Documents', icon: 'document', match: ['/staff/documents'] },
		] }] : []),
		...(has('admin') ? [{ key: 'admin' as const, label: 'Admin', items: [
			{ href: '/admin', label: 'Overview', icon: 'overview' }, { href: '/admin/families', label: 'Families', icon: 'families' }, { href: '/admin/applications', label: 'Applications', icon: 'application' },
			{ href: '/admin/reenrollment', label: 'Re-enrollment', icon: 'student' }, { href: '/admin/classes', label: 'Classes', icon: 'document-lines' }, { href: '/admin/calendar', label: 'Calendar', icon: 'calendar' },
			{ href: '/admin/announcements', label: 'Announcements', icon: 'announcement' }, { href: '/admin/website', label: 'Website', icon: 'globe' },
			// One list of written and uploaded documents. A written one's review workspace (/staff/documents/<slug>)
			// and the reader (/documents) are shared with Teacher and Family; from here they stay in Admin.
			{ href: '/admin/documents', label: 'Documents', icon: 'document', match: ['/staff/documents', '/documents'] },
			// Forms families fill out (their "To do"), each with a tracker at /admin/forms/<id>.
			{ href: '/admin/forms', label: 'Forms', icon: 'edit' }, { href: '/admin/classreach', label: 'ClassReach', icon: 'families' },
			// The board's on-call rotation, members and email previews (/admin/board/*).
			{ href: '/admin/board', label: 'Board', icon: 'calendar' },
			// What people send from the feedback button.
			{ href: '/admin/feedback', label: 'Feedback', icon: 'message' },
			...(has('super_admin') ? [{ href: '/admin/hiring', label: 'Hiring', icon: 'student' }, { href: '/admin/people', label: 'People', icon: 'lock' }] : []),
		] }] : has('board') ? [{ key: 'admin' as const, label: 'Board', items: [
			// Board without Admin (lib/board-access.ts): families, their applications and the on-call schedule.
			{ href: '/admin/families', label: 'Families', icon: 'families' }, { href: '/admin/applications', label: 'Applications', icon: 'application' },
			{ href: '/admin/board', label: 'Board', icon: 'calendar' },
		] }] : []),
		// Finance: its own role, like Developer. Admin alone doesn't see it.
		...(has('finance') ? [{ key: 'finance' as const, label: 'Finance', items: [
			{ href: '/finance', label: 'Budget', icon: 'overview' }, { href: '/finance/families', label: 'Family accounts', icon: 'families' }, { href: '/finance/plans', label: 'Tuition plans', icon: 'document-lines' },
			{ href: '/finance/payments', label: 'Payments', icon: 'check' }, { href: '/finance/settings', label: 'Finance settings', icon: 'settings' },
		] }] : []),
		...(has('developer') ? [{ key: 'developer' as const, label: 'Developer', items: [
			{ href: '/developer/emails', label: 'Email templates', icon: 'message', match: ['/developer'] }, { href: '/developer/emails/log', label: 'Email audit log', icon: 'document-lines' }, { href: '/developer/config', label: 'Config', icon: 'settings' },
		] }] : []),
	];
}

/** Which inboxes a person has. A student has only their own; a teacher who is also a parent has two. */
export function inboxes({ roles }: NavInput): { student: boolean; family: boolean; school: boolean } {
	const student = roles.includes('student');
	return { student, family: !student && roles.includes('guardian'), school: !student && (roles.includes('staff') || roles.includes('admin')) };
}

/**
 * Tools that belong to every area, pinned at the foot of the sidebar (and first in the phone menu).
 * Opening one never changes the area. Messages goes to the person's own inbox: a student's,
 * the school's (teachers and admins, with or without Teacher) or the family's. Someone with both
 * the school's and their family's opens the one for the area they're in; the page tabs between them.
 */
export function globalItems(input: NavInput, area: AreaKey): NavItem[] {
	const box = inboxes(input);
	const items: NavItem[] = [];
	if (box.student) items.push({ href: '/s/messages', label: 'Messages', icon: 'message', badge: ['/s/messages'] });
	else if (box.school || box.family) {
		const href = box.school && !(box.family && area === 'family') ? '/staff/messages' : '/g/messages';
		items.push({ href, label: 'Messages', icon: 'message', match: ['/staff/messages', '/g/messages'].filter((path) => path !== href && (path === '/g/messages' ? box.family : box.school)), badge: [...(box.school ? ['/staff/messages'] : []), ...(box.family ? ['/g/messages'] : [])] });
	}
	return items;
}

/** Every path a global tool opens: these pages keep whatever area the person is in. */
const GLOBAL_PATHS = ['/s/messages', '/g/messages', '/staff/messages'];

const under = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
/** How specifically an item claims a path: the length of its longest matching href or match root, or 0. */
const claim = (item: NavItem, path: string) => Math.max(0, ...[item.href, ...(item.match ?? [])].filter((root) => under(root, path)).map((root) => root.length));
/** Exact match, for the highlighted tab. */
export const inItem = (item: NavItem, path: string) => item.href === path || !!item.match?.includes(path);

/** Where a path lands with no hint: the area its prefix belongs to (the pre-hint behaviour). */
function prefixArea(path: string, keys: AreaKey[]): AreaKey | undefined {
	const pick: AreaKey = under('/admin', path) ? 'admin' : under('/finance', path) ? 'finance' : under('/developer', path) ? 'developer'
		: under('/staff', path) ? (keys.includes('staff') ? 'staff' : 'admin') : 'family';
	return keys.includes(pick) ? pick : undefined;
}

/**
 * The area a page shows in.
 * 1. Pages every area shares (Messages) keep the hinted area.
 * 2. Otherwise the sections whose tabs claim the page (by exact path or as a parent): the hinted
 *    area if it is one of them, else the most specific claim (earlier section on a tie).
 * 3. A page no tab claims (Settings, a detail page outside any tab) keeps the hinted area, or
 *    falls back to its URL prefix.
 * The hint only counts when it names an area this person has.
 */
export function resolveArea(sections: NavSection[], path: string, hint?: string | null): AreaKey {
	const keys = sections.map((section) => section.key);
	const hinted = isAreaKey(hint) && keys.includes(hint) ? hint : undefined;
	const fallback = () => hinted ?? prefixArea(path, keys) ?? keys[0];
	if (GLOBAL_PATHS.some((root) => under(root, path))) return fallback();
	const scored = sections.map((section) => ({ key: section.key, score: Math.max(0, ...section.items.map((item) => claim(item, path))) })).filter((entry) => entry.score > 0);
	if (!scored.length) return fallback();
	if (hinted && scored.some((entry) => entry.key === hinted)) return hinted;
	return scored.reduce((best, entry) => (entry.score > best.score ? entry : best)).key;
}

/**
 * Where Documents leads from a written document's review workspace (/staff/documents…): Admin's one
 * list when the person is in Admin, else Teacher's review list. Same resolution as the layout, so a
 * bookmark or back link never moves someone out of the area they're in.
 */
export function documentsHome(roles: readonly string[], hint?: string | null): '/admin/documents' | '/staff/documents' {
	return resolveArea(navSections({ roles }), '/staff/documents', hint) === 'admin' ? '/admin/documents' : '/staff/documents';
}

/**
 * One rule for who can see a document, and one set of words for it, whether the document
 * is written in the portal (a "page", table `documents`) or an uploaded file (table
 * `school_documents`). Pure: no database, so pages, routes, client scripts and tests share it.
 *
 * "Who can see it" is one ladder for both kinds. Stored values are kept (`families` on pages
 * and `everyone` on files both read "Families and staff"); Phase 2 adds `public` to both and
 * `staff` to files.
 *
 *   label                 page       file       who sees it (admins always see everything)
 *   Public                public     public     anyone with the link, signed in or not
 *   Families and staff    families   everyone   guardians, staff (and students, pages only)
 *   Staff only            staff      staff      staff
 *   <Grade> families      -          grade      guardians with a student in that grade, staff
 *   One family            -          family     that household's guardians
 *
 * Prospects, applicants and other sign-ins without one of those roles see Public only. A viewer
 * of `null` is someone signed out: Public only. Access is the union of a person's roles.
 */
export type DocKind = 'page' | 'file';
export type DocViewer = {
	/** The household (families.id) signed in. */
	id: string;
	roles: readonly string[];
	/** Grades of the household's students (for grade files). */
	grades?: readonly string[];
};
export type AccessDoc = { kind: DocKind; audience: string; grade?: string; familyId?: string };

/** Stored audiences each kind accepts. */
export const PAGE_AUDIENCES = ['public', 'families', 'staff'] as const;
export const FILE_AUDIENCES = ['public', 'everyone', 'staff', 'grade', 'family'] as const;
export type PageAudience = (typeof PAGE_AUDIENCES)[number];
export type FileAudience = (typeof FILE_AUDIENCES)[number];

/** A stored audience, or the kind's "Families and staff" value for anything unknown. */
export function pageAudience(value: unknown): PageAudience {
	return (PAGE_AUDIENCES as readonly string[]).includes(String(value)) ? value as PageAudience : 'families';
}
export function fileAudience(value: unknown): FileAudience {
	return (FILE_AUDIENCES as readonly string[]).includes(String(value)) ? value as FileAudience : 'everyone';
}

/** The rung of the ladder, whatever the kind stores. */
export type Rung = 'public' | 'families' | 'staff' | 'grade' | 'family' | 'none';
export function rungOf(doc: Pick<AccessDoc, 'kind' | 'audience'>): Rung {
	if (doc.audience === 'public') return 'public';
	if (doc.audience === 'staff') return 'staff';
	if (doc.kind === 'page') return doc.audience === 'families' ? 'families' : 'none';
	if (doc.audience === 'everyone') return 'families';
	if (doc.audience === 'grade' || doc.audience === 'family') return doc.audience;
	return 'none';
}

/** Anyone with the link, no sign-in. */
export const isPublic = (doc: Pick<AccessDoc, 'audience'>) => doc.audience === 'public';

const has = (viewer: DocViewer, role: string) => viewer.roles.includes(role);

/** May this person (null: signed out) open this document? Public: anyone. Otherwise admins always may. */
export function canSee(doc: AccessDoc, viewer: DocViewer | null): boolean {
	const rung = rungOf(doc);
	if (rung === 'public') return true;
	if (!viewer) return false;
	if (has(viewer, 'admin')) return true;
	const guardian = has(viewer, 'guardian'), staff = has(viewer, 'staff');
	switch (rung) {
		// Students read the family handbook as they always could (pages only).
		case 'families': return guardian || staff || (doc.kind === 'page' && has(viewer, 'student'));
		case 'staff': return staff;
		case 'grade': return staff || (guardian && !!doc.grade && (viewer.grades ?? []).includes(doc.grade));
		case 'family': return guardian && !!doc.familyId && doc.familyId === viewer.id;
		default: return false;
	}
}

/**
 * Should it be listed on this person's Documents page? What they can see, minus other
 * households' private files: an admin may open those, but they are managed from Admin,
 * not read as the admin's own.
 */
export function inReadingList(doc: AccessDoc, viewer: DocViewer): boolean {
	if (doc.kind === 'file' && doc.audience === 'family' && doc.familyId !== viewer.id) return false;
	return canSee(doc, viewer);
}

/** Rows a teacher who is also a parent shouldn't forward get a small "Staff only" tag. */
export const isStaffOnly = (doc: Pick<AccessDoc, 'kind' | 'audience'>) => rungOf(doc) === 'staff';

export const ADMINS_SEE_EVERYTHING = 'Admins always see everything.';

/** "3rd grade", "Kindergarten" (as on the Classes pages). */
const gradeLabel = (grade: string) => grade === 'K' ? 'Kindergarten' : grade ? `${grade}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<string, string>)[grade] ?? 'th'} grade` : 'One grade';

/** The one label for who can see a document, for either kind. */
export function visibilityLabel(doc: Pick<AccessDoc, 'kind' | 'audience' | 'grade'>): string {
	switch (rungOf(doc)) {
		case 'public': return 'Public';
		case 'staff': return 'Staff only';
		case 'grade': return `${gradeLabel(doc.grade ?? '')} families`;
		case 'family': return 'One family';
		default: return 'Families and staff';
	}
}

const HINTS = {
	public: 'Anyone with the link. No sign-in. Can be linked from trinityclassical.academy.',
	families: 'Every family and all staff, after signing in. Not on the public website.',
	staff: 'Teachers and admins, after signing in. Families cannot see it.',
	grade: 'Families with a student in this grade, plus staff.',
	family: 'Only this family, plus admins. No other families or teachers.',
} as const;

/** "Who can see it" choices per kind, in ladder order: stored value, label, helper line. */
export const VISIBILITY_OPTIONS: Record<DocKind, readonly { value: string; label: string; hint: string }[]> = {
	page: [
		{ value: 'public', label: 'Public', hint: HINTS.public },
		{ value: 'families', label: 'Families and staff', hint: HINTS.families },
		{ value: 'staff', label: 'Staff only', hint: HINTS.staff },
	],
	file: [
		{ value: 'public', label: 'Public', hint: HINTS.public },
		{ value: 'everyone', label: 'Families and staff', hint: HINTS.families },
		{ value: 'staff', label: 'Staff only', hint: HINTS.staff },
		{ value: 'grade', label: 'One grade', hint: HINTS.grade },
		{ value: 'family', label: 'One family', hint: HINTS.family },
	],
};

/**
 * Publishing: who can read it, said plainly. Visibility and email are separate facts; the
 * confirm states both (see publishSentence).
 */
export function readersSentence(doc: Pick<AccessDoc, 'kind' | 'audience' | 'grade'>): string {
	switch (rungOf(doc)) {
		case 'public': return 'Anyone with the link can read it.';
		case 'staff': return 'Teachers and admins can read it after signing in.';
		case 'grade': return `${gradeLabel(doc.grade ?? '')} families and staff can read it after signing in.`;
		case 'family': return 'Only this family and admins can read it.';
		case 'families': return 'Every family and all staff can read it after signing in.';
		default: return 'Only admins can read it.';
	}
}

/** The opt-in box at publish. Staff only emails staff; everything else says families. */
export function emailChoiceLabel(doc: Pick<AccessDoc, 'kind' | 'audience'>): string {
	return rungOf(doc) === 'staff' ? 'Email staff that it’s available' : 'Email families that it’s available';
}

/** Who an email would reach, counted: households and staff (one email per account). */
export type RecipientCount = { families: number; staff: number };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "4 families and 3 staff", "1 family", "no one". */
export function recipientsPhrase(count: RecipientCount): string {
	const parts = [count.families ? plural(count.families, 'family', 'families') : '', count.staff ? `${count.staff} staff` : ''].filter(Boolean);
	return parts.length ? parts.join(' and ') : 'no one';
}

/**
 * The publish confirm: who can read it, then whether anyone is emailed. `emailed` is null when the
 * box is unticked: "No one is emailed." Public never emails the public, only families and staff.
 */
export function publishSentence(doc: Pick<AccessDoc, 'kind' | 'audience' | 'grade'>, emailed: RecipientCount | null): string {
	const readers = readersSentence(doc);
	if (!emailed || emailed.families + emailed.staff === 0) return `${readers} No one is emailed.`;
	return `${readers} ${recipientsPhrase(emailed).replace(/^./, (c) => c.toUpperCase())} will be emailed.`;
}

/**
 * Categories organise both kinds. `value` is what's stored on uploaded files (unchanged);
 * `label` is what people read. "Forms and info" reads as "General info" so it doesn't
 * collide with Forms.
 */
export const DOC_CATEGORIES = [
	{ value: 'Handbooks and policies', label: 'Handbooks & policies' },
	{ value: 'Calendars', label: 'Calendars' },
	{ value: 'Supply lists', label: 'Supply lists' },
	{ value: 'Report cards', label: 'Report cards' },
	{ value: 'Letters', label: 'Letters' },
	{ value: 'Forms and info', label: 'General info' },
] as const;
export type DocCategoryLabel = (typeof DOC_CATEGORIES)[number]['label'];
export const CATEGORY_LABELS: readonly DocCategoryLabel[] = DOC_CATEGORIES.map((item) => item.label);
/** Written documents have no stored category yet; they are handbooks and policies. */
export const PAGE_CATEGORY: DocCategoryLabel = 'Handbooks & policies';

const squash = (value: string) => value.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]+/g, ' ').trim();
const BY_KEY = new Map<string, DocCategoryLabel>(DOC_CATEGORIES.flatMap((item) => [[squash(item.value), item.label], [squash(item.label), item.label]]));
// Older or hand-typed values, mapped to the nearest category.
for (const [value, label] of [['Handbook', 'Handbooks & policies'], ['Handbooks', 'Handbooks & policies'], ['Policies', 'Handbooks & policies'], ['Policy', 'Handbooks & policies'], ['Calendar', 'Calendars'], ['Supply list', 'Supply lists'], ['Supplies', 'Supply lists'], ['Report card', 'Report cards'], ['Letter', 'Letters'], ['Newsletters', 'Letters'], ['Forms', 'General info'], ['Info', 'General info']] as const) BY_KEY.set(squash(value), label);

/** The category label for a stored value; anything unrecognised is General info. */
export function categoryLabel(stored: string): DocCategoryLabel {
	return BY_KEY.get(squash(String(stored ?? ''))) ?? 'General info';
}

/** The stored value to write for a label or stored value (uploads keep the existing vocabulary). */
export function categoryValue(input: string): string {
	const label = categoryLabel(input);
	return DOC_CATEGORIES.find((item) => item.label === label)!.value;
}

/** The small format tag beside a title: Page for written documents, PDF or File for uploads. */
export function formatTag(doc: { kind: DocKind; contentType?: string; fileName?: string }): 'Page' | 'PDF' | 'File' {
	if (doc.kind === 'page') return 'Page';
	return doc.contentType === 'application/pdf' || /\.pdf$/i.test(doc.fileName ?? '') ? 'PDF' : 'File';
}

/**
 * Who an opt-in "it's available" email goes to. Recipients follow visibility; there is no second
 * picker. Households are enrolled families (the guardian role) with their students' grades; staff
 * are people with the staff or admin role. Public never emails the public: it reaches the same
 * families and staff as "Families and staff". One email per account: a teacher whose own household
 * is emailed gets that one, not a second staff copy.
 */
export type RecipientHousehold = { id: string; email: string; grades: readonly string[] };
export type RecipientStaff = { email: string; familyId: string };
export type RecipientPool = { households: readonly RecipientHousehold[]; staff: readonly RecipientStaff[] };

export function pickRecipients(doc: AccessDoc, pool: RecipientPool): { households: RecipientHousehold[]; staff: RecipientStaff[] } {
	const rung = rungOf(doc);
	const households = pool.households.filter((home) => {
		if (rung === 'public' || rung === 'families') return true;
		if (rung === 'grade') return !!doc.grade && home.grades.includes(doc.grade);
		if (rung === 'family') return !!doc.familyId && home.id === doc.familyId;
		return false;
	});
	const covered = new Set(households.map((home) => home.id));
	const staff = ['public', 'families', 'staff', 'grade'].includes(rung) ? pool.staff.filter((person) => !covered.has(person.familyId)) : [];
	return { households, staff };
}

/** The exact count for each choice, for the publish checkbox (same rule as the send). */
export function recipientCount(doc: AccessDoc, pool: RecipientPool): RecipientCount {
	const picked = pickRecipients(doc, pool);
	return { families: picked.households.length, staff: picked.staff.length };
}

import { db, dbReady } from './db.ts';
import { sendTemplate } from './email-catalog.ts';
import { routeEmail } from './accounts.ts';
import { notifyAddresses } from './notify-address.ts';
import { schoolYearOf, shiftSchoolYear } from './applications.ts';
import { pickRecipients, recipientCount, VISIBILITY_OPTIONS, type AccessDoc, type DocKind, type RecipientCount, type RecipientPool } from './document-access.ts';

/**
 * The only way a document emails anyone: an admin ticks "Email families that it's available"
 * (or "Email staff") at publish, and the page calls notifyDocument after the publish succeeds.
 * Visibility never emails on its own: not on save, draft, unpublish, migration or seed.
 * Recipients follow visibility (pickRecipients in document-access.ts).
 */
export async function recipientPool(): Promise<RecipientPool> {
	await dbReady();
	const current = schoolYearOf(), next = shiftSchoolYear(current, 1);
	const [households, staff] = await Promise.all([
		// Enrolled this year or next: the households that have the guardian role (access.ts).
		db()`
			select f.id, f.email, coalesce((select array_agg(c.grade) from children c where c.family_id = f.id and c.kind = 'student'), '{}') as grades
			from families f
			where f.merged_into_id is null and f.email <> ''
				and exists (select 1 from enrollments e join children c on c.id = e.child_id where c.family_id = f.id and e.status = 'enrolled' and e.school_year in (${current}, ${next}))
			order by f.id`,
		// One row per person with staff or admin access (all of a person's emails share it).
		db()`
			select distinct on (coalesce(e.person_id::text, e.email)) e.email, e.family_id
			from family_emails e join families f on f.id = e.family_id
			where f.merged_into_id is null and e.child_id is null and e.roles && array['staff', 'admin']::text[]
			order by coalesce(e.person_id::text, e.email), e.is_primary desc, e.email`,
	]);
	return {
		households: households.map((row) => ({ id: String(row.id), email: String(row.email), grades: (row.grades as string[]).map(String) })),
		staff: staff.map((row) => ({ email: String(row.email), familyId: String(row.family_id) })),
	};
}

/**
 * Live counts for the publish checkbox, per "Who can see it" choice: by stored audience, plus by
 * grade and by family for those choices. The form shows the one that matches the current choice.
 */
export type RecipientCounts = { audience: Record<string, RecipientCount>; grade: Record<string, RecipientCount>; family: Record<string, RecipientCount> };
export async function documentRecipientCounts(kind: DocKind, grades: readonly string[] = []): Promise<RecipientCounts> {
	const pool = await recipientPool();
	const audience: Record<string, RecipientCount> = {};
	for (const option of VISIBILITY_OPTIONS[kind]) if (option.value !== 'grade' && option.value !== 'family') audience[option.value] = recipientCount({ kind, audience: option.value }, pool);
	const grade: Record<string, RecipientCount> = {};
	const family: Record<string, RecipientCount> = {};
	if (kind === 'file') {
		for (const value of grades) grade[value] = recipientCount({ kind, audience: 'grade', grade: value }, pool);
		// Only households that would get it are listed; any other family counts as no one.
		for (const home of pool.households) family[home.id] = { families: 1, staff: 0 };
	}
	return { audience, grade, family };
}

/** Send "it's available" to everyone who can see it (one email per account). Returns who was emailed. */
export async function notifyDocument(doc: AccessDoc & { title: string; link: string }): Promise<RecipientCount> {
	const picked = pickRecipients(doc, await recipientPool());
	const vars = { title: doc.title, link: doc.link };
	for (const home of picked.households) await sendTemplate('document.new', await routeEmail(home.id, 'announcements', home.email), vars);
	// Staff: one per person already; each copy goes to the address that person chose for notifications.
	for (const to of await notifyAddresses(picked.staff.map((person) => person.email))) await sendTemplate('document.new', to, vars);
	return { families: picked.households.length, staff: picked.staff.length };
}

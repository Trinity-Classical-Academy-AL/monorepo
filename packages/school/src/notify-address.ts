import { db, dbReady } from './db.ts';
import type { Result } from './result.ts';

/**
 * Emails belong to people, and each person names one of their sign-in emails as the one that
 * gets notifications (family_people.notify_email_id; see person-notify-schema.ts). Anything
 * that emails a list of addresses runs it through notifyTargets/notifyAddresses so each
 * person gets one copy, at the address they chose.
 *
 * For each address on the list:
 * - an address with a person goes to that person's notification address when the pointer is
 *   valid: one of that person's own emails, not a student login, and verified;
 * - otherwise (no pointer, it was removed, it points at someone else's or an unverified email)
 *   to the person's default: their primary verified email, else their earliest verified one,
 *   the same rule the backfill used, so a person still gets one copy, not one per address;
 * - a person with no verified email at all, an address with no person yet, a student login or
 *   an address that is not a sign-in (STAFF_NOTIFY_EMAIL) stays as itself.
 * Then one target per person, and no address twice (case-insensitive), in first-seen order.
 */
export type NotifyTarget = {
	/** Where the one copy goes. */
	to: string;
	/** The person, or null for an address with no person. */
	personId: string | null;
	/** Every address of this person (lowercase), or just the address itself; for `except` checks. */
	addresses: string[];
};

const clean = (emails: string[]) => [...new Set(emails.flatMap((value) => String(value ?? '').split(',')).map((value) => value.trim().toLowerCase()).filter(Boolean))];

export async function notifyTargets(emails: string[]): Promise<NotifyTarget[]> {
	const input = clean(emails);
	if (!input.length) return [];
	await dbReady();
	// One read: each address's person, their valid choice, their default, and all their addresses.
	const rows = await db()`
		select lower(e.email) as email, e.person_id, lower(n.email) as chosen, lower(d.email) as fallback,
			coalesce((select array_agg(lower(o.email)) from family_emails o where o.person_id = e.person_id and o.child_id is null), '{}') as owned
		from family_emails e
		left join family_people p on p.id = e.person_id
		left join family_emails n on n.id = p.notify_email_id and n.person_id = e.person_id and n.child_id is null and n.verified_at is not null
		left join lateral (
			select o.email from family_emails o where o.person_id = e.person_id and o.child_id is null and o.verified_at is not null
			order by o.is_primary desc, o.verified_at, o.created_at, o.id limit 1) d on e.person_id is not null
		where lower(e.email) = any(${input}::text[]) and e.child_id is null`;
	const found = new Map(rows.map((row) => [String(row.email), row]));
	const byPerson = new Map<string, string[]>();
	for (const row of rows) if (row.person_id) byPerson.set(String(row.person_id), (row.owned as string[]).map(String));
	const out: NotifyTarget[] = [];
	const seenPeople = new Set<string>();
	for (const email of input) {
		const row = found.get(email);
		const personId = row?.person_id ? String(row.person_id) : null;
		if (personId && seenPeople.has(personId)) continue;
		const to = String(row?.chosen || row?.fallback || email);
		if (personId) seenPeople.add(personId);
		const addresses = personId ? [...new Set([...(byPerson.get(personId) ?? []), email])] : [email];
		const already = out.find((target) => target.to === to);
		if (already) {
			// Same final address reached another way (e.g. STAFF_NOTIFY_EMAIL is also someone's choice).
			already.addresses = [...new Set([...already.addresses, ...addresses])];
			continue;
		}
		out.push({ to, personId, addresses });
	}
	return out;
}

/** The addresses to send to: one per person, at their notification address. */
export async function notifyAddresses(emails: string[]): Promise<string[]> {
	return (await notifyTargets(emails)).map((target) => target.to);
}

type Sql = ReturnType<typeof db>;

/**
 * Keep each person's pointer valid after their emails move (merges): a valid pointer stays; one
 * that is empty or now invalid takes `prefer` when that is valid (the merged-away person's
 * choice), else the default (primary verified, earliest verified, then primary, earliest).
 * Valid: the person's own non-student email, verified unless they have no verified email.
 * With `fillEmpty: false` an empty pointer stays empty (it already means "the default").
 */
export async function fixNotifyEmail(sql: Sql, personIds: string[], prefer: string | null = null, options: { fillEmpty?: boolean } = {}): Promise<void> {
	if (!personIds.length) return;
	await sql`
		update family_people p set notify_email_id = coalesce(
			(select n.id from family_emails n where n.id = p.notify_email_id and n.person_id = p.id and n.child_id is null
				and (n.verified_at is not null or not exists (select 1 from family_emails v where v.person_id = p.id and v.child_id is null and v.verified_at is not null))),
			(select n.id from family_emails n where n.id = ${prefer}::uuid and n.person_id = p.id and n.child_id is null
				and (n.verified_at is not null or not exists (select 1 from family_emails v where v.person_id = p.id and v.child_id is null and v.verified_at is not null))),
			(select e.id from family_emails e where e.person_id = p.id and e.child_id is null
				order by (e.verified_at is not null) desc, e.is_primary desc, e.verified_at nulls last, e.created_at, e.id limit 1))
		where p.id = any(${personIds}::uuid[]) and (${options.fillEmpty ?? true} or p.notify_email_id is not null)`;
}

const uuid = (value: string) => /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value);

/** The emails a person can choose from, and the one notifications go to now. */
export type NotifyChoice = { personId: string; current: string; options: { id: string; email: string; verified: boolean; primary: boolean }[] };

/** A person's sign-in email as notifyAddressOf needs it. */
export type NotifyEmailRow = { id: string; email: string; primary: boolean; verifiedAt: Date | string | null; createdAt: Date | string | null };

const time = (value: Date | string | null) => (value ? new Date(value).getTime() : Infinity);

/**
 * The address a person's notifications go to, from their (non-student) emails and pointer, with
 * no query: the same rule notifyTargets applies in SQL. Their pointer when it is one of these
 * and verified; else their primary verified email, else their earliest verified one; else (no
 * verified email) `self`, the address being resolved, or their first email.
 */
export function notifyAddressOf(emails: NotifyEmailRow[], notifyEmailId: string | null, self?: string): string {
	const chosen = emails.find((item) => item.id === notifyEmailId && item.verifiedAt);
	if (chosen) return chosen.email.toLowerCase();
	const fallback = emails.filter((item) => item.verifiedAt)
		.sort((a, b) => Number(b.primary) - Number(a.primary) || time(a.verifiedAt) - time(b.verifiedAt) || time(a.createdAt) - time(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
	return (fallback?.email ?? self ?? emails[0]?.email ?? '').toLowerCase();
}

/** A person's choice from their emails (ordered primary first, then oldest) and pointer, with no query. */
export function notifyChoiceOf(personId: string, emails: NotifyEmailRow[], notifyEmailId: string | null): NotifyChoice | null {
	if (!emails.length) return null;
	const options = emails.map((item) => ({ id: item.id, email: item.email, verified: Boolean(item.verifiedAt), primary: item.primary }));
	return { personId, current: notifyAddressOf(emails, notifyEmailId, emails[0].email), options };
}

const choiceFrom = (personId: string, rows: Record<string, unknown>[]): NotifyChoice | null => notifyChoiceOf(
	personId,
	rows.map((row) => ({ id: String(row.id), email: String(row.email), primary: Boolean(row.is_primary), verifiedAt: (row.verified_at as Date | null) ?? null, createdAt: (row.created_at as Date | null) ?? null })),
	rows[0]?.notify_email_id ? String(rows[0].notify_email_id) : null,
);

/** The choice for the person who signs in with `email` (null when it is not a guardian's sign-in or has no person yet). One query. */
export async function notifyChoiceFor(email: string): Promise<NotifyChoice | null> {
	await dbReady();
	const rows = await db()`
		select o.person_id, o.id, o.email, o.verified_at, o.created_at, o.is_primary, p.notify_email_id
		from family_emails e join family_people p on p.id = e.person_id
		join family_emails o on o.person_id = e.person_id and o.child_id is null
		where lower(e.email) = ${email.trim().toLowerCase()} and e.child_id is null
		order by o.is_primary desc, o.created_at, o.id`;
	return rows.length ? choiceFrom(String(rows[0].person_id), rows) : null;
}

/** The emails a person can choose from and where notifications go now. One query. */
export async function notifyChoice(personId: string): Promise<NotifyChoice | null> {
	if (!uuid(personId)) return null;
	await dbReady();
	const rows = await db()`
		select e.id, e.email, e.verified_at, e.created_at, e.is_primary, p.notify_email_id
		from family_emails e join family_people p on p.id = e.person_id
		where e.person_id = ${personId} and e.child_id is null order by e.is_primary desc, e.created_at, e.id`;
	return choiceFrom(personId, rows);
}

/**
 * Choose where a person's notifications go. The email must be one of that person's own,
 * verified, non-student sign-ins (and in `familyId` when given); anything else is refused, so a
 * posted id can never point a person at someone else's address.
 */
export async function setNotifyEmail(input: { personId: string; emailId: string; familyId?: string }): Promise<Result<{ email: string }>> {
	await dbReady();
	if (!uuid(input.personId) || !uuid(input.emailId) || (input.familyId !== undefined && !uuid(input.familyId))) return { ok: false, error: 'Choose one of this person’s emails.' };
	const [row] = await db()`
		select e.email, e.verified_at from family_emails e join family_people p on p.id = e.person_id
		where e.id = ${input.emailId} and e.person_id = ${input.personId} and e.child_id is null
			and (${input.familyId ?? null}::uuid is null or (p.family_id = ${input.familyId ?? null}::uuid and e.family_id = ${input.familyId ?? null}::uuid))`;
	if (!row) return { ok: false, error: 'Choose one of this person’s emails.' };
	if (!row.verified_at) return { ok: false, error: 'Verify that email before sending notifications to it.' };
	await db()`update family_people set notify_email_id = ${input.emailId} where id = ${input.personId}`;
	return { ok: true, email: String(row.email) };
}

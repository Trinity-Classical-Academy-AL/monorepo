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
	const rows = await db()`
		select lower(e.email) as email, e.person_id, lower(n.email) as chosen, lower(d.email) as fallback
		from family_emails e
		left join family_people p on p.id = e.person_id
		left join family_emails n on n.id = p.notify_email_id and n.person_id = e.person_id and n.child_id is null and n.verified_at is not null
		left join lateral (
			select o.email from family_emails o where o.person_id = e.person_id and o.child_id is null and o.verified_at is not null
			order by o.is_primary desc, o.verified_at, o.created_at, o.id limit 1) d on e.person_id is not null
		where lower(e.email) = any(${input}::text[]) and e.child_id is null`;
	const found = new Map(rows.map((row) => [String(row.email), row]));
	const personIds = [...new Set(rows.filter((row) => row.person_id).map((row) => String(row.person_id)))];
	const owned = personIds.length
		? await db()`select person_id, lower(email) as email from family_emails where person_id = any(${personIds}::uuid[]) and child_id is null`
		: [];
	const byPerson = new Map<string, string[]>();
	for (const row of owned) byPerson.set(String(row.person_id), [...(byPerson.get(String(row.person_id)) ?? []), String(row.email)]);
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

/** The choice for the person who signs in with `email` (null when it is not a guardian's sign-in or has no person yet). */
export async function notifyChoiceFor(email: string): Promise<NotifyChoice | null> {
	await dbReady();
	const [row] = await db()`select person_id from family_emails where lower(email) = ${email.trim().toLowerCase()} and child_id is null and person_id is not null`;
	return row ? notifyChoice(String(row.person_id)) : null;
}

export async function notifyChoice(personId: string): Promise<NotifyChoice | null> {
	if (!uuid(personId)) return null;
	await dbReady();
	const rows = await db()`
		select id, email, verified_at is not null as verified, is_primary from family_emails
		where person_id = ${personId} and child_id is null order by is_primary desc, created_at, id`;
	if (!rows.length) return null;
	const options = rows.map((row) => ({ id: String(row.id), email: String(row.email), verified: Boolean(row.verified), primary: Boolean(row.is_primary) }));
	const [target] = await notifyTargets([options[0].email]);
	return { personId, current: target?.to ?? options[0].email, options };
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

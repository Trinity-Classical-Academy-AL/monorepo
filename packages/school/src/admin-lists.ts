import { db, dbReady } from './db.ts';
import { claimedSql, selfStartedSql } from './account-origin.ts';
import { formatTourWhen } from './tours/model.ts';

/** Read list data in a fixed number of queries, independent of family count. */
export async function listEnrolledFamilies() {
	await dbReady();
	const rows = await db()`
		select f.id, f.name, f.email, f.created_at,
			coalesce((select jsonb_agg(jsonb_build_object('name', s.name, 'grade', s.grade) order by s.name)
				from (select id, family_id, name, grade, teacher from children where kind = 'student') s where s.family_id = f.id), '[]'::jsonb) as students
		from families f where 'guardian' = any(f.roles) and f.merged_into_id is null
		order by f.created_at desc
	`;
	return rows.map((row) => ({
		id: String(row.id), name: String(row.name), email: String(row.email),
		createdAt: new Date(row.created_at).toISOString(),
		students: row.students as Array<{ name: string; grade: string }>,
	}));
}

export async function listProspectAccounts() {
	await dbReady();
	const rows = await db()`
		select f.id, f.name, f.email, f.created_at,
			coalesce((select jsonb_agg(jsonb_build_object('firstName', c.first_name, 'schoolYear', c.school_year)
				order by c.position, c.first_name) from (select id, family_id, name as first_name, grade, school_year, position from children where kind = 'prospective') c where c.family_id = f.id), '[]'::jsonb) as children,
			b.slot_date::text as slot_date, b.start_time, b.end_time, b.id as booking_id,
			r.status as request_status, r.proposed_date::text as proposed_date, r.proposed_start, r.proposed_end,
			exists (select 1 from enrollments e join children c on c.id = e.child_id where c.family_id = f.id and e.status = 'enrolled'
				and e.school_year >= school_year_of((now() at time zone 'America/Chicago')::date)) as enrolled
		from families f
		left join lateral (
			select h.id, s.slot_date, s.start_time, s.end_time
			from tour_holds h left join tour_slots s on s.id = h.slot_id
			where h.family_id = f.id and h.kind = 'slot' and h.status <> 'cancelled'
			order by h.created_at desc limit 1
		) b on true
		-- The newest open request for another time: new/contacted wait on staff; proposed waits on the family.
		left join lateral (
			select h.status, h.proposed_date, h.proposed_start, h.proposed_end from tour_holds h
			where h.family_id = f.id and h.kind = 'other' and h.status <> 'cancelled'
			order by h.created_at desc limit 1
		) r on true
		where ('prospect' = any(f.roles) or not (f.roles && array['prospect', 'guardian', 'admin']::text[]))
			and not ('guardian' = any(f.roles)) and f.merged_into_id is null
		order by f.created_at desc
	`;
	return rows.map((row) => ({
		id: String(row.id), name: String(row.name), email: String(row.email),
		createdAt: new Date(row.created_at).toISOString(),
		children: row.children as Array<{ firstName: string; schoolYear: string }>,
		// A deleted slot leaves an active hold with an empty formatted time, as before.
		tour: row.booking_id ? `Booked ${row.slot_date ? formatTourWhen(String(row.slot_date), String(row.start_time), String(row.end_time)) : ''}` : requestLabel(row) || 'None',
	}));
}

/**
 * Every portal account with all of its emails, children and tour state, for the
 * combined Families directory. Staff-only accounts (admin without prospect or
 * guardian) are left out.
 */
/** An open request for another tour time: "Time requested" (staff to propose) or "Time proposed: …" (family to accept). */
function requestLabel(row: Record<string, unknown>): string {
	if (!row.request_status) return '';
	if (row.request_status !== 'proposed') return 'Time requested';
	return row.proposed_date ? `Time proposed: ${formatTourWhen(String(row.proposed_date), String(row.proposed_start || '00:00'), String(row.proposed_end || row.proposed_start || '00:00'))}` : 'Time proposed';
}

export async function listFamilyAccounts() {
	await dbReady();
	const rows = await db()`
		select f.id, f.name, f.household_name, f.email, f.phone, f.roles, f.created_at, f.last_sign_in_at,
			coalesce((select array_agg(e.email order by e.is_primary desc, e.created_at) from family_emails e where e.family_id = f.id and e.child_id is null), '{}') as emails,
			coalesce((select array_agg(c.first_name order by c.position, c.first_name) from (select id, family_id, name as first_name, grade, school_year, position from children where kind = 'prospective') c where c.family_id = f.id), '{}') as children,
			coalesce((select array_agg(s.name order by s.name) from (select id, family_id, name, grade, teacher from children where kind = 'student') s where s.family_id = f.id), '{}') as students,
			b.slot_date::text as slot_date, b.start_time, b.end_time, b.id as booking_id,
			r.id as request_id, r.status as request_status, r.proposed_date::text as proposed_date, r.proposed_start, r.proposed_end,
			t.id as tour_id, t.status as tour_status, t.day::text as tour_day, t.start_time as tour_start, t.end_time as tour_end,
			exists (select 1 from enrollments e join children c on c.id = e.child_id where c.family_id = f.id and e.status = 'enrolled'
				and e.school_year >= school_year_of((now() at time zone 'America/Chicago')::date)) as enrolled,
			${claimedSql()} as claimed, ${selfStartedSql()} as self_started
		from families f
		left join lateral (
			select h.id, s.slot_date, s.start_time, s.end_time
			from tour_holds h left join tour_slots s on s.id = h.slot_id
			where h.family_id = f.id and h.kind = 'slot' and h.status <> 'cancelled'
			order by h.created_at desc limit 1
		) b on true
		-- The newest open request for another time: new/contacted wait on staff; proposed waits on the family.
		left join lateral (
			select h.id, h.status, h.proposed_date, h.proposed_start, h.proposed_end from tour_holds h
			where h.family_id = f.id and h.kind = 'other' and h.status <> 'cancelled'
			order by h.created_at desc limit 1
		) r on true
		-- The tour staff can act on (getTourRequest): an upcoming booked tour, else an open request, else an upcoming cancelled tour.
		left join lateral (
			select h.id, h.status, coalesce(s.slot_date, h.proposed_date) as day, coalesce(s.start_time, h.proposed_start) as start_time, coalesce(s.end_time, h.proposed_end) as end_time
			from tour_holds h left join tour_slots s on s.id = h.slot_id
			where h.family_id = f.id and coalesce(s.slot_type, 'tour') in ('tour', 'private_tour')
				and case when h.status = 'cancelled' then coalesce(s.slot_date, h.proposed_date) >= (now() at time zone 'America/Chicago')::date
					else h.kind = 'other' or s.slot_date >= (now() at time zone 'America/Chicago')::date end
			order by h.status <> 'cancelled' desc, h.kind = 'slot' desc, h.created_at desc limit 1
		) t on true
		where f.merged_into_id is null and ('prospect' = any(f.roles) or 'guardian' = any(f.roles) or not (f.roles && array['admin', 'staff']::text[]))
		order by f.created_at desc
	`;
	return rows.map((row) => {
		const emails = [...new Set([String(row.email), ...(row.emails as string[])].map((email) => email.toLowerCase()))];
		return {
			id: String(row.id), name: String(row.name), householdName: String(row.household_name || ''), email: String(row.email), emails,
			phone: String(row.phone || ''), roles: row.roles as string[],
			createdAt: new Date(row.created_at).toISOString(),
			lastSignInAt: row.last_sign_in_at ? new Date(row.last_sign_in_at).toISOString() : null,
			children: [...(row.students as string[]), ...(row.children as string[])].filter((name, index, all) => name && all.indexOf(name) === index),
			tour: row.booking_id ? (row.slot_date ? `Booked ${formatTourWhen(String(row.slot_date), String(row.start_time), String(row.end_time))}` : 'Booked') : requestLabel(row)
				|| (row.tour_status === 'cancelled' ? `Cancelled: ${formatTourWhen(String(row.tour_day), String(row.tour_start || '00:00'), String(row.tour_end || row.tour_start || '00:00'))}` : ''),
			tourDate: row.slot_date ? String(row.slot_date) : null,
			/** The tour staff can change from the tour sheet (?tour=1): booked, requested, proposed, or cancelled and still ahead. */
			tourId: row.tour_id ? String(row.tour_id) : null,
			/** Has a child enrolled for this school year or later. */
			enrolled: Boolean(row.enrolled),
			/** Someone has signed up or in. False for a record staff started (a tour for an email-only family, an import) or a sign-up never finished (selfStarted). */
			claimed: Boolean(row.claimed),
			/** They began at the public sign-in form themselves; staff didn't add them. */
			selfStarted: Boolean(row.self_started),
		};
	});
}
export type FamilyAccount = Awaited<ReturnType<typeof listFamilyAccounts>>[number];

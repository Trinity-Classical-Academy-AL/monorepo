import { CAMPUS } from '../campus.ts';
import { sendTemplate } from '../email-catalog.ts';
import { portalOrigin } from '../email.ts';
import { reserve, type ReservationParty } from '../scheduling/reserve.ts';
import { cancelHolds } from '../scheduling/cancel.ts';
import { chicagoToday } from '../scheduling/schedule-series.ts';
import type { Result } from '../result.ts';
import { randomUUID } from 'node:crypto';
import { db, dbReady, type Sql } from '../db.ts';
import { fieldErrorMessage } from '../result.ts';
import { sendEmail, notifyStaff } from '../email.ts';
import { NOTIFICATION_CATEGORIES, routeEmail } from '../accounts.ts';
import { cleanGrades, clip } from '../contact-input.ts';
import { formatTourWhen } from './model.ts';
import { slotStarted } from '../time.ts';
import type { SlotFields } from './slots.ts';
import { defaultTourTime } from './website.ts';

export async function requestOtherTourTime(input: {
	familyId: string;
	familyName: string;
	email: string;
	phone: string;
	otherTime: string;
	grades: string[];
	note: string;
	days?: string[];
	dayParts?: string[];
	earliest?: string;
	headCount?: number;
}): Promise<Result> {
	await dbReady();
	const days = (input.days ?? []).filter((day) => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(day));
	const dayParts = (input.dayParts ?? []).filter((part) => ['Morning', 'Midday', 'Afternoon'].includes(part));
	const earliest = /^\d{4}-\d{2}-\d{2}$/.test(input.earliest ?? '') ? input.earliest! : null;
	const headCount = Math.max(1, Math.trunc(input.headCount ?? 1) || 1);
	const composed = [days.join(', '), dayParts.join(', '), earliest ? `after ${earliest}` : ''].filter(Boolean).join(' · ');
	const otherTime = clip(input.otherTime || composed, 500);
	if (otherTime.length < 3 && days.length === 0 && dayParts.length === 0) return { ok: false, error: 'Choose a time to continue.' };
	const grades = cleanGrades(input.grades);
	const note = clip(input.note, 2000);
	const phone = clip(input.phone, 40);
	const name = clip(input.familyName, 160) || input.email;
	await db()`
		insert into tour_holds (id, family_id, kind, status, family_name, email, phone, grades, note, other_time, head_count, days, day_parts, earliest_date)
		values (${randomUUID()}, ${input.familyId}, 'other', 'new', ${name}, ${input.email}, ${phone}, ${grades}, ${note}, ${otherTime || composed}, ${headCount}, ${days}, ${dayParts}, ${earliest})
	`;
	const inbox = await routeEmail(input.familyId, 'tours', input.email);
	await sendTemplate('tour.request-received', inbox, { name, time: otherTime || composed, campus: CAMPUS });
	// Staff alert (the family gets their own receipt above). One request sends one of each.
	await notifyStaff(`Tour request from ${name}: propose a time`, `${name} would like to tour: ${otherTime}.\nParty of ${headCount} · ${input.email}${phone ? ` · ${phone}` : ''}${grades.length ? `\nGrades: ${grades.join(', ')}` : ''}${note ? `\nNote: ${note}` : ''}\n\nPropose a time: ${portalOrigin()}/admin/calendar/rsvps?show=reply`, { kind: 'staff.tour-time-request', except: [inbox, input.email] });
	return { ok: true };
}

type TourTime = { date: string; start: string; end: string; when: string };
const tourTime = (date: unknown, start: unknown, end: unknown): TourTime => {
	const time = { date: String(date), start: String(start || '').slice(0, 5), end: String(end || start || '').slice(0, 5), when: '' };
	return { ...time, when: formatTourWhen(time.date, time.start || '00:00', time.end || time.start || '00:00') };
};

export type OpenTourRequest = {
	id: string; familyId: string; name: string; email: string; phone: string; headCount: number; note: string;
	otherTime: string; createdAt: string; status: 'new' | 'contacted' | 'proposed' | 'confirmed' | 'cancelled';
	/** What the family asked for on /tour (Request a different time): weekdays (Mon…Fri), parts of the day (Morning, Midday, Afternoon), not before (YYYY-MM-DD), grades. */
	days: string[]; dayParts: string[]; earliest: string | null; grades: string[];
	/** request: needs a time; proposed: waiting on the family; booked: an upcoming tour; cancelled: an upcoming tour that was cancelled. */
	state: TourState;
	/** The time staff proposed (YYYY-MM-DD, HH:MM), when status is 'proposed'. */
	proposed: TourTime | null;
	/** The booked time: the upcoming tour, or the one that was cancelled. */
	booked: TourTime | null;
	/** Where the form starts: this tour's proposed or booked time, else the usual tour time (defaultTourTime). */
	time: { start: string; end: string };
};
type TourState = 'request' | 'proposed' | 'booked' | 'cancelled';

/**
 * One family tour, with what staff can still do to it, or null. Campus tours and
 * requested (private) tours only: open houses, info nights and interviews are fixed
 * times, and a tour that has started is history. A cancelled tour can be set up
 * again while its time hasn't come and the family has no other tour.
 */
async function findTour(sql: Sql, id: string, lock = false) {
	if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
	const [row] = await sql`
		select h.id, h.family_id, h.kind, h.status, h.family_name, h.email, h.phone, h.head_count, h.grades, h.note, h.other_time, h.created_at, h.slot_id,
			h.days, h.day_parts, h.earliest_date::text as earliest_date,
			h.proposed_date::text as proposed_date, h.proposed_start, h.proposed_end,
			s.slot_date::text as slot_date, s.start_time, s.end_time, s.slot_type,
			exists (select 1 from tour_holds o left join tour_slots t on t.id = o.slot_id
				where o.family_id = h.family_id and o.id <> h.id and o.status <> 'cancelled' and coalesce(t.slot_type, 'tour') <> 'interview'
					and (o.kind = 'other' or t.slot_date >= ${chicagoToday()}::date)) as has_other
		from tour_holds h left join tour_slots s on s.id = h.slot_id
		where h.id = ${id} ${lock ? sql`for update of h` : sql``}
	`;
	const state = row ? tourState(row) : null;
	return row && state ? { row, state } : null;
}

function tourState(row: Record<string, unknown>): TourState | null {
	if (row.slot_type && row.slot_type !== 'tour' && row.slot_type !== 'private_tour') return null;
	if (row.status !== 'cancelled') {
		if (row.kind === 'other') return row.status === 'proposed' ? 'proposed' : 'request';
		return row.slot_date && !slotStarted(String(row.slot_date), String(row.start_time)) ? 'booked' : null;
	}
	const [date, start] = row.slot_date ? [row.slot_date, row.start_time] : [row.proposed_date, row.proposed_start || '23:59'];
	return date && !row.has_other && !slotStarted(String(date), String(start)) ? 'cancelled' : null;
}

/** A family's tour that staff can still answer, change, book, cancel or set up again (see findTour). */
export async function getTourRequest(id: string): Promise<OpenTourRequest | null> {
	await dbReady();
	const found = await findTour(db(), id);
	if (!found) return null;
	const { row, state } = found;
	const proposed = state === 'proposed' && row.proposed_date ? tourTime(row.proposed_date, row.proposed_start, row.proposed_end) : null;
	const booked = row.slot_date ? tourTime(row.slot_date, row.start_time, row.end_time)
		: state === 'cancelled' && row.proposed_date ? tourTime(row.proposed_date, row.proposed_start, row.proposed_end) : null;
	const current = proposed ?? booked;
	return {
		id: String(row.id), familyId: String(row.family_id ?? ''), name: String(row.family_name || row.email), email: String(row.email), phone: String(row.phone ?? ''),
		headCount: Number(row.head_count ?? 1), note: String(row.note ?? ''), otherTime: String(row.other_time ?? ''),
		createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
		status: String(row.status) as OpenTourRequest['status'], state,
		days: (row.days as string[] | null) ?? [], dayParts: (row.day_parts as string[] | null) ?? [], earliest: row.earliest_date ? String(row.earliest_date) : null, grades: (row.grades as string[] | null) ?? [],
		proposed, booked,
		time: current ? { start: current.start, end: current.end } : await defaultTourTime(),
	};
}

/** Returned from a transaction to roll it back with this result. */
class Rollback { result: { ok: false; error: string }; constructor(result: { ok: false; error: string }) { this.result = result; } }

/**
 * Staff set a family's tour time: propose it (the family accepts it on /tour) or
 * book it now. Works on a request, a proposed time, a booked tour (it moves) and
 * a cancelled one (set up again). A booked tour leaves its old time first, so its
 * seat is free; a private time nobody holds any more is removed. One family email.
 */
export async function replyToTourRequest(input: {
	id: string;
	date: string;
	start: string;
	end: string;
	mode: 'confirmed' | 'proposed';
	message: string;
}): Promise<Result<{}, { fields?: SlotFields }>> {
	await dbReady();
	const invalid = checkTourTime(input);
	if (invalid) return invalid;
	const message = input.message.trim().slice(0, 1000);
	const gone = { ok: false as const, error: 'That request is no longer open.' };
	const saved = await db().begin(async (tx) => {
		const sql = tx as unknown as Sql;
		// Same lock order as accepting a proposal: the time, then the family, then the row.
		await sql`select pg_advisory_xact_lock(hashtext(${`tour-time:${input.date}:${input.start}:${input.end}`}))`;
		const [owner] = /^[0-9a-f-]{36}$/i.test(input.id) ? [...await sql`select family_id from tour_holds where id = ${input.id}`] : [];
		if (!owner) return gone;
		await sql`select pg_advisory_xact_lock(hashtext(${'family:' + String(owner.family_id)}))`;
		const found = await findTour(sql, input.id, true);
		if (!found) return gone;
		const { row: hold } = found;
		// Off the old time (its seat frees up): the tour is a request again until it's proposed or booked below.
		if (input.mode === 'proposed') {
			await sql`update tour_holds set kind = 'other', slot_id = null, status = 'proposed',
				proposed_date = ${input.date}::date, proposed_start = ${input.start}, proposed_end = ${input.end}, reply_message = ${message}
				where id = ${input.id}`;
		} else {
			await sql`update tour_holds set kind = 'other', slot_id = null, status = 'contacted' where id = ${input.id}`;
			const confirmed = await confirmRequestedTime(sql, { id: input.id, party: requestParty(hold), date: input.date, start: input.start, end: input.end, message });
			if (!confirmed.ok) throw new Rollback(confirmed);
		}
		if (hold.slot_id) await sql`delete from tour_slots where id = ${hold.slot_id} and slot_type = 'private_tour' and not exists (select 1 from tour_holds where slot_id = ${hold.slot_id})`;
		return { ok: true as const, hold };
	}).catch((error) => { if (error instanceof Rollback) return error.result; throw error; });
	if (!saved.ok) return saved;
	await emailTourTime(saved.hold, { ...input, message });
	return { ok: true };
}

type TourTimeInput = { date: string; start: string; end: string; mode: 'confirmed' | 'proposed'; message: string };

/** The time staff typed: a real date, end after start, not already started. */
function checkTourTime(input: TourTimeInput): { ok: false; error: string; fields: SlotFields } | null {
	const fields: SlotFields = {};
	if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) fields.date = 'Enter a date.';
	if (!/^\d{2}:\d{2}$/.test(input.start) || !/^\d{2}:\d{2}$/.test(input.end) || input.start >= input.end) fields.end = 'End must be after start.';
	else if (!fields.date && slotStarted(input.date, input.start)) fields.date = 'That time has already passed. Choose a later one.';
	return Object.keys(fields).length ? { ok: false, error: fieldErrorMessage(fields, { plural: true }), fields } : null;
}

/** One family email per staff answer: the time to accept (tour.proposed) or the confirmation (tour.confirmed). */
async function emailTourTime(hold: Record<string, unknown>, input: TourTimeInput) {
	const inbox = await routeEmail(String(hold.family_id), 'tours', String(hold.email));
	const when = formatTourWhen(input.date, input.start, input.end);
	if (input.mode === 'proposed') await sendTemplate('tour.proposed', inbox, { name: String(hold.family_name), when, message: input.message, link: `${portalOrigin()}/tour` });
	else await sendTemplate('tour.confirmed', inbox, { name: String(hold.family_name), when, message: input.message, campus: CAMPUS });
}

/**
 * Staff start a tour for a prospective family that has none: propose a time or
 * book it, as if the family had asked (replyToTourRequest). A family known only
 * by an email (an inquiry or an updates sign-up) gets a portal record for that
 * email, with no password: signing in with it later (they're sent to /tour)
 * claims the record and shows the tour. One family email, one activity note.
 * Returns the family's id (new for an email-only family: its Families key changes to it).
 * A family that already has a tour gets `existing` (its id) and nothing changes.
 */
export async function startStaffTour(input: TourTimeInput & {
	/** A portal family; else `email` (and `name`, `phone`) start one. */
	familyId?: string; email?: string; name?: string; phone?: string;
	by: string;
}): Promise<Result<{ familyId: string }, { fields?: SlotFields; existing?: string; familyId?: string }>> {
	await dbReady();
	const invalid = checkTourTime(input);
	if (invalid) return invalid;
	const message = input.message.trim().slice(0, 1000);
	const email = (input.email ?? '').trim().toLowerCase();
	if (!input.familyId && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'That family has no email to send the tour to.' };
	if (input.familyId && !/^[0-9a-f-]{36}$/i.test(input.familyId)) return { ok: false, error: 'That family is gone.' };
	const holdId = randomUUID();
	const saved = await db().begin(async (tx) => {
		const sql = tx as unknown as Sql;
		// Same lock order as replyToTourRequest: the time, then the family.
		await sql`select pg_advisory_xact_lock(hashtext(${`tour-time:${input.date}:${input.start}:${input.end}`}))`;
		let familyId = input.familyId ?? '';
		if (!familyId) {
			// Two starts for one email at once make one family.
			await sql`select pg_advisory_xact_lock(hashtext(${'family-email:' + email}))`;
			const [found] = await sql`select coalesce(f.merged_into_id, f.id) as id from families f
				where f.id = coalesce((select family_id from family_emails where email = ${email}), (select id from families where lower(email) = ${email} limit 1))`;
			familyId = found ? String(found.id) : '';
		}
		await sql`select pg_advisory_xact_lock(hashtext(${'family:' + (familyId || email)}))`;
		let family: Record<string, unknown> | undefined;
		if (familyId) [family] = await sql`select id, coalesce(nullif(household_name, ''), name) as name, email, phone, roles from families where id = ${familyId} and merged_into_id is null`;
		if (!family && input.familyId) return { ok: false as const, error: 'That family is gone.' };
		if (family && (family.roles as string[]).includes('guardian')) return { ok: false as const, error: 'They’re already enrolled.' };
		if (family) {
			// One tour at a time: a request, a proposed time or an upcoming booking is opened instead.
			const [active] = await sql`select h.id from tour_holds h left join tour_slots s on s.id = h.slot_id
				where h.family_id = ${familyId} and h.status <> 'cancelled' and coalesce(s.slot_type, 'tour') in ('tour', 'private_tour')
					and (h.kind = 'other' or s.slot_date >= ${chicagoToday()}::date)
				order by h.created_at desc limit 1`;
			if (active) return { ok: false as const, error: 'They already have a tour. It’s open here to change.', existing: String(active.id), familyId };
		} else {
			familyId = randomUUID();
			const name = clip(input.name ?? '', 160);
			const [first, ...rest] = name.split(/\s+/);
			await sql`insert into families (id, name, first_name, last_name, email, phone, password_hash, roles)
				values (${familyId}, ${name}, ${first ?? ''}, ${rest.join(' ')}, ${email}, ${clip(input.phone ?? '', 40)}, ${''}, ${['prospect']})`;
			await sql`insert into family_emails (id, family_id, email, is_primary) values (${randomUUID()}, ${familyId}, ${email}, true)`;
			await sql`insert into notification_routes (family_id, category, email, is_default)
				select ${familyId}::uuid, category, ${email}, true from unnest(${[...NOTIFICATION_CATEGORIES]}::text[]) as category on conflict do nothing`;
			family = { id: familyId, name, email, phone: clip(input.phone ?? '', 40) };
		}
		const hold = { id: holdId, family_id: familyId, family_name: String(family.name || input.name || family.email), email: String(family.email || email), phone: String(family.phone ?? ''), head_count: 1, grades: [], note: '' };
		if (input.mode === 'proposed') {
			await sql`insert into tour_holds (id, family_id, kind, status, family_name, email, phone, proposed_date, proposed_start, proposed_end, reply_message)
				values (${holdId}, ${familyId}, 'other', 'proposed', ${hold.family_name}, ${hold.email}, ${hold.phone}, ${input.date}::date, ${input.start}, ${input.end}, ${message})`;
		} else {
			await sql`insert into tour_holds (id, family_id, kind, status, family_name, email, phone)
				values (${holdId}, ${familyId}, 'other', 'contacted', ${hold.family_name}, ${hold.email}, ${hold.phone})`;
			const confirmed = await confirmRequestedTime(sql, { id: holdId, party: requestParty(hold), date: input.date, start: input.start, end: input.end, message });
			if (!confirmed.ok) throw new Rollback(confirmed);
		}
		const when = formatTourWhen(input.date, input.start, input.end);
		await sql`insert into family_activity (id, family_id, by, kind, note) values (${randomUUID()}, ${familyId}, ${input.by}, 'note',
			${input.mode === 'proposed' ? `Proposed a tour: ${when}. Emailed them to accept it.` : `Booked a tour: ${when}. Emailed them the confirmation.`})`;
		return { ok: true as const, hold };
	}).catch((error) => { if (error instanceof Rollback) return error.result; throw error; });
	if (!saved.ok) return saved;
	await emailTourTime(saved.hold, { ...input, message });
	return { ok: true, familyId: saved.hold.family_id };
}

export async function declineTourRequest(id: string): Promise<boolean> {
	await dbReady();
	const rows = await cancelHolds(db(), { id, kind: 'other' });
	const row = rows[0];
	if (!row) return false;
	await sendTemplate('tour.declined', await routeEmail(String(row.family_id), 'tours', String(row.email)), { name: String(row.family_name), time: String(row.other_time || 'that time'), link: `${portalOrigin()}/tour` });
	return true;
}

export async function acceptProposedHold(id: string, familyId: string): Promise<Result> {
	await dbReady();
	const rows = await db()`
		select id, family_id, family_name, email, phone, head_count, grades, note, proposed_date::text as proposed_date, proposed_start, proposed_end
		from tour_holds
		where id = ${id} and family_id = ${familyId} and status = 'proposed'
	`;
	const hold = rows[0];
	if (!hold?.proposed_date) return { ok: false, error: 'That proposal is no longer open.' };
	const time = { id, party: requestParty(hold), date: String(hold.proposed_date), start: String(hold.proposed_start), end: String(hold.proposed_end) };
	if (slotStarted(time.date, time.start)) return { ok: false, error: 'That time has already passed. Ask the school for another.' };
	// A refused time leaves nothing behind (no empty private time).
	return await db().begin(async (tx) => {
		const confirmed = await confirmRequestedTime(tx as unknown as Sql, time);
		if (!confirmed.ok) throw new Rollback(confirmed);
		return confirmed;
	}).catch((error) => { if (error instanceof Rollback) return error.result; throw error; });
}

/** Replies and accepted proposals obey the same slot lock and capacity as bookings. Caller owns the transaction. */
async function confirmRequestedTime(tx: Sql, input: { id: string; party: ReservationParty; date: string; start: string; end: string; message?: string }): Promise<Result> {
	// Serialize creation at a requested time; a rule may also occupy the unique time key.
	await tx`select pg_advisory_xact_lock(hashtext(${`tour-time:${input.date}:${input.start}:${input.end}`}))`;
	// The family's own time: a private tour, never published or open to other families.
	// (If an open tour already sits at that exact time, the family joins it instead.)
	await tx`insert into tour_slots (id, slot_date, start_time, end_time, capacity, capacity_unit, slot_type, published)
		values (${randomUUID()}, ${input.date}::date, ${input.start}, ${input.end}, 1, 'families', 'private_tour', false)
		on conflict (slot_date, start_time, end_time) do nothing`;
	const [found] = await tx`select id, slot_type from tour_slots where slot_date = ${input.date}::date and start_time = ${input.start} and end_time = ${input.end}`;
	if (!found) return { ok: false, error: 'That time is already gone.' };
	// Never into an interview, open house or info night that happens to share the time.
	if (found.slot_type !== 'tour' && found.slot_type !== 'private_tour') return { ok: false, error: 'Another event already uses that exact time. Choose a different time.' };
	const result = await reserve(tx, { slotId: String(found.id), party: input.party, today: chicagoToday(), source: { kind: 'confirmation', holdId: input.id, message: input.message } });
	return result.ok ? { ok: true } : result;
}

function requestParty(hold: Record<string, unknown>): ReservationParty {
	return { familyId: String(hold.family_id), name: String(hold.family_name), email: String(hold.email), phone: String(hold.phone),
		headCount: Number(hold.head_count), grades: Array.isArray(hold.grades) ? hold.grades.map(String) : [], note: String(hold.note) };
}

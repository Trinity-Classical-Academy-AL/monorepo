import { db, dbReady } from './db.ts';
import { eventDate, startedBy, chicagoToday } from './time.ts';
import { formatTourWhen } from './tours/model.ts';

/**
 * What a family did, for the staff timeline on their page: RSVPs, tour and
 * interview bookings, requests for another tour time, and forms they submitted.
 * Each row carries its current state as a badge (cancelled, proposed, past).
 * Inquiries, applications and list sign-ups come from the directory already.
 */
export type FamilyTimelineRow = {
	at: string; kind: 'rsvp' | 'tour' | 'interview' | 'request' | 'form';
	title: string; preview: string; badge?: { text: string; tone: string };
};

export async function familyTimeline(familyId: string): Promise<FamilyTimelineRow[]> {
	await dbReady();
	const today = chicagoToday();
	const [rsvps, holds, forms] = await Promise.all([
		db()`select r.created_at, r.head_count, e.title, e.starts_at, e.all_day, coalesce(e.ends_at, e.starts_at + interval '3 hours') < now() as ended
			from rsvps r join events e on e.id = r.event_id where r.family_id = ${familyId}`,
		db()`select h.created_at, h.kind, h.status, h.other_time, h.head_count, h.proposed_date::text as proposed_date, h.proposed_start, h.proposed_end,
				s.slot_date::text as slot_date, s.start_time, s.end_time, s.slot_type
			from tour_holds h left join tour_slots s on s.id = h.slot_id where h.family_id = ${familyId}`,
		db()`select a.submitted_at, f.title from form_assignments a join school_forms f on f.id = a.form_id
			where a.family_id = ${familyId} and a.status = 'submitted' and a.submitted_at is not null`,
	]);
	const iso = (value: unknown) => new Date(value as string | Date).toISOString();
	const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
	const rows: FamilyTimelineRow[] = [];
	for (const row of rsvps) {
		rows.push({ at: iso(row.created_at), kind: 'rsvp', title: `RSVPed: ${row.title}`,
			preview: `${people(Number(row.head_count))} · ${eventDate(iso(row.starts_at), false)}`,
			badge: row.ended ? { text: 'Past', tone: 'b-gray' } : undefined });
	}
	for (const row of holds) {
		const cancelled = row.status === 'cancelled';
		if (row.kind === 'other') {
			const proposed = row.status === 'proposed' && row.proposed_date ? formatTourWhen(String(row.proposed_date), String(row.proposed_start || '00:00'), String(row.proposed_end || row.proposed_start || '00:00')) : '';
			// A booked tour that staff moved back to a proposal has no request text of its own.
			rows.push({ at: iso(row.created_at), kind: 'request', title: row.other_time ? 'Asked for a tour time' : 'Tour time proposed', preview: proposed ? `We proposed ${proposed}` : String(row.other_time || 'Any time'),
				badge: cancelled ? { text: 'Cancelled', tone: 'b-gray' } : proposed ? { text: 'Time proposed', tone: 'b-gold' } : { text: 'Needs a time', tone: 'b-gold' } });
			continue;
		}
		const interview = row.slot_type === 'interview';
		const when = row.slot_date ? formatTourWhen(String(row.slot_date), String(row.start_time), String(row.end_time)) : 'Time removed';
		const past = row.slot_date ? startedBy(String(row.slot_date), String(row.start_time), today) : false;
		rows.push({ at: iso(row.created_at), kind: interview ? 'interview' : 'tour', title: interview ? 'Booked an interview' : 'Booked a tour',
			preview: interview ? when : `${when} · ${people(Number(row.head_count || 1))}`,
			badge: cancelled ? { text: 'Cancelled', tone: 'b-gray' } : past ? { text: 'Past', tone: 'b-gray' } : { text: 'Upcoming', tone: 'b-green' } });
	}
	for (const row of forms) rows.push({ at: iso(row.submitted_at), kind: 'form', title: `Submitted ${row.title}`, preview: 'Form' });
	return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

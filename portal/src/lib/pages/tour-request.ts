import { declineTourRequest, defaultTourTime, getTourRequest, listIncoming, replyToTourRequest, staffCancelHold, startStaffTour, type OpenTourRequest } from '@tca/school';
import type { ActionOutcome } from '../actions.ts';
import type { DirectoryFamily } from './families.ts';

/**
 * A family's tour, from any admin page that shows it (Calendar → RSVPs, the
 * Families sheet, a family's page). One form: propose a time (the family accepts
 * it in the portal) or book it outright (they already agreed by email). The same
 * form changes a proposed time, moves a booked tour, and sets up a cancelled one
 * again. A booked tour can be cancelled (no email); a request can be declined.
 *
 * `done(sent)` is where to go after. `draft` keeps what was typed when the server says no.
 */
type Sent = 'proposed' | 'booked' | 'moved' | 'declined' | 'cancelled' | 'exists';
export function tourRequestActions(done: (sent: Sent, familyId?: string) => string, draft: Record<string, string>, by = '') {
	return {
		// A family with no tour (the sheet opened as a new tour): start one, proposed or booked.
		// The family is looked up from its key on the server: a portal family's id, an inquiry's id, or `u:<email>`.
		'tour-start': async (form: FormData): Promise<ActionOutcome<never>> => {
			for (const key of ['family', 'date', 'start', 'end', 'message', 'mode']) draft[key] = String(form.get(key) ?? '');
			const mode = draft.mode === 'confirmed' ? 'confirmed' : 'proposed';
			const who = await tourFamily(draft.family);
			if (!who) return { error: 'That family is gone.' };
			const sent = await startStaffTour({ ...who, date: draft.date, start: draft.start, end: draft.end, mode, message: draft.message, by });
			// They already have a tour (someone else just started one): the sheet shows it.
			if (!sent.ok && sent.existing) return { redirect: done('exists', sent.familyId) };
			// An email-only family now has a portal record: its sheet is found by that id.
			return sent.ok ? { redirect: done(mode === 'proposed' ? 'proposed' : 'booked', sent.familyId) } : { error: sent.error };
		},
		'tour-reply': async (form: FormData): Promise<ActionOutcome<never>> => {
			for (const key of ['id', 'date', 'start', 'end', 'message', 'mode']) draft[key] = String(form.get(key) ?? '');
			const mode = draft.mode === 'confirmed' ? 'confirmed' : 'proposed';
			const sent = await replyToTourRequest({ id: draft.id, date: draft.date, start: draft.start, end: draft.end, mode, message: draft.message });
			return sent.ok ? { redirect: done(mode === 'proposed' ? 'proposed' : form.get('booked') ? 'moved' : 'booked') } : { error: sent.error };
		},
		'tour-decline': async (form: FormData): Promise<ActionOutcome<never>> => {
			await declineTourRequest(String(form.get('id') ?? ''));
			return { redirect: done('declined') };
		},
		// Staff cancel a booked tour: the time opens up and no email is sent (as Cancel on the calendar).
		'tour-cancel': async (form: FormData): Promise<ActionOutcome<never>> => {
			const id = String(form.get('id') ?? '');
			if ((await getTourRequest(id))?.state !== 'booked' || !(await staffCancelHold(id))) return { error: 'That tour can’t be cancelled: it has already happened or was cancelled.' };
			return { redirect: done('cancelled') };
		},
	};
}

/** Who a new tour is for, from a Families key (see DirectoryFamily.key). */
async function tourFamily(key: string): Promise<{ familyId: string } | { email: string; name: string; phone: string } | null> {
	if (key.startsWith('u:')) return { email: key.slice(2), name: '', phone: '' };
	const inquiry = (await listIncoming()).find((row) => row.id === key);
	if (inquiry) return { email: inquiry.email, name: inquiry.name, phone: inquiry.phone };
	return /^[0-9a-f-]{36}$/i.test(key) ? { familyId: key } : null;
}

/** The tour sheet for a family with no tour yet (Propose a tour time): no request, starts at the usual tour time. */
export type NewTour = Omit<OpenTourRequest, 'state' | 'status'> & { state: 'new'; status: 'new'; familyKey: string };
export async function newTour(row: DirectoryFamily): Promise<NewTour> {
	return {
		id: '', familyKey: row.key, familyId: row.account?.id ?? '', name: row.name || row.emails[0], email: row.emails[0], phone: row.phone,
		headCount: 1, note: '', otherTime: '', createdAt: '', status: 'new', state: 'new', days: [], dayParts: [], earliest: null, grades: [], proposed: null, booked: null, time: await defaultTourTime(),
	};
}

const SENT: Record<string, string> = {
	booked: 'Tour booked. They were emailed the confirmation.',
	moved: 'Tour moved. They were emailed the new time.',
	declined: 'Request declined.',
	cancelled: 'Tour cancelled. No email was sent.',
	exists: 'They already have a tour. Nothing was sent.',
};
export const TOUR_REQUEST_TOASTS = { 'tour-sent': (value: string) => SENT[value] ?? 'Time proposed. They were emailed it to accept.' };

/** `url` with `changes` applied (empty value removes the key). */
export function withParams(url: URL, changes: Record<string, string>): string {
	const next = new URL(url);
	for (const [key, value] of Object.entries(changes)) value ? next.searchParams.set(key, value) : next.searchParams.delete(key);
	return next.pathname + next.search;
}

/** Where a tour request is handled: its family's sheet with the tour form open. One still waiting on a time opens
 *  itself (Families, ?tour=<id>), even when the family also has a booked tour; any other opens the family's current
 *  tour (?tour=1). A request from someone with no portal account: the old RSVPs URL, which still renders its tour sheet. */
export function tourRequestHref(request: { id: string; familyId: string; status: string }) {
	if (!request.familyId) return `/admin/calendar/rsvps?reply=${encodeURIComponent(request.id)}`;
	const tour = ['new', 'contacted'].includes(request.status) ? request.id : '1';
	return `/admin/families?family=${encodeURIComponent(request.familyId)}&tour=${encodeURIComponent(tour)}`;
}

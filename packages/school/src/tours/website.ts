import { chicagoToday, listSeries, type ScheduleSeries } from '../scheduling/schedule-series.ts';
import { formatTourClock, slotTypeLabel } from './model.ts';
import { listTourSlotSummary } from './slots.ts';
import { startedBy } from '../time.ts';

// Times and how many families fit come from each tour time, so the note stays general.
export const TOUR_NOTE = "Tours run during a normal school day, so you'll see classes in session. Please arrive a few minutes early; we begin with chapel. To respect our teachers' and staff's time, we wrap up on schedule.";

const DAY_NAMES = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
export function tourClockRange(start: string, end: string): string {
	const first = formatTourClock(start), last = formatTourClock(end);
	return `${first.slice(-2) === last.slice(-2) ? first.slice(0, -3) : first} to ${last}`;
}
export async function publishedTourSummary() {
	const rules = (await listSeries()).filter(r => r.published && r.type === 'tour');
	if (!rules.length) return null;
	const days = [...new Set(rules.flatMap(r => r.weekdays))].sort((a, b) => a - b);
	return { when: days.map(d => DAY_NAMES[d]).join(' & '), time: tourClockRange(rules[0].start, rules[0].end), note: TOUR_NOTE };
}
/** Used when there's no active published tour schedule. */
export const FALLBACK_TOUR_TIME = { start: '09:00', end: '10:00' };
/** The usual tour time: the active published tour schedule's (as the portal home shows), else 9–10 AM. */
export function tourTimeFrom(rules: Pick<ScheduleSeries, 'type' | 'published' | 'endsOn' | 'start' | 'end'>[], today = chicagoToday()): { start: string; end: string } {
	const rule = rules.find(r => r.published && r.type === 'tour' && r.endsOn >= today);
	return rule ? { start: rule.start.slice(0, 5), end: rule.end.slice(0, 5) } : { ...FALLBACK_TOUR_TIME };
}
/** New tour times and replies to tour requests start from this. */
export async function defaultTourTime(today = chicagoToday()) {
	return tourTimeFrom(await listSeries(), today);
}
export async function websiteTourSlots(today = chicagoToday()) {
	const [all, summary] = await Promise.all([listTourSlotSummary({ publicOnly: true, today }), publishedTourSummary()]);
	return { summary, slots: all.filter(s => s.type === 'tour' && s.published && s.date >= today && !startedBy(s.date, s.start, today) && s.taken < s.capacity).slice(0, 3)
		.map(s => ({ when: s.when, type: slotTypeLabel(s.type), open: s.taken < s.capacity })) };
}

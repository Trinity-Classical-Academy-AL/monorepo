import { CAMPUS } from '../campus.ts';
import { portalOrigin } from '../email.ts';
import { sendTemplate } from '../email-catalog.ts';
import { sendEmail } from '../email.ts';
import { routeEmail } from '../accounts.ts';
import type { CancelledHold } from '../scheduling/schedule-series.ts';
import { formatTourWhen } from './model.ts';
import { slotStarted } from '../time.ts';

export { slotStarted } from '../time.ts';

/** Tell booked families the school cancelled their time. Times already past send nothing. Returns how many were emailed. */
export async function notifyCancelledTours(holds: CancelledHold[]): Promise<number> {
	let sent = 0;
	for (const hold of holds) {
		if (!hold.slot_date || slotStarted(hold.slot_date, hold.start_time)) continue;
		const when = formatTourWhen(hold.slot_date, hold.start_time, hold.end_time);
		const inbox = await routeEmail(hold.family_id, 'tours', hold.email);
		if (hold.slot_type === 'interview') await sendTemplate('interview.school-cancelled', inbox, { name: hold.family_name, when, link: `${portalOrigin()}/applications` });
		else await sendTemplate('tour.school-cancelled', inbox, { name: hold.family_name, when, link: `${portalOrigin()}/tour` });
		sent += 1;
	}
	return sent;
}

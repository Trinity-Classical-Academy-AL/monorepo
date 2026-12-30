import { guestRsvpEvent } from '@tca/school';
import { safeNext } from './security.ts';

export async function rsvpReturnNotice(next: string | null, lookup = guestRsvpEvent): Promise<string> {
	const id = /^\/rsvp\/([0-9a-f-]{36})$/i.exec(safeNext(next) ?? '')?.[1];
	if (!id) return '';
	const event = await lookup(id);
	return event ? `Create an account or sign in to RSVP for ${event.title}.` : 'Create an account or sign in to RSVP.';
}

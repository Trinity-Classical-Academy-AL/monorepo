/**
 * Who may edit or delete a staff note: admins any note, anyone else only their own
 * (the note's `by` is the author's sign-in email; compared case-insensitively).
 */
export type NoteActor = { email: string; roles: readonly string[] };

export function mayChangeNote(by: string, actor: NoteActor): boolean {
	if (actor.roles.includes('admin')) return true;
	const mine = actor.email.trim().toLowerCase();
	return !!mine && by.trim().toLowerCase() === mine;
}

// Fake board members for a local database only (board1..board4@example.com, and the Dev roles menu's
// board@example.com), in the on-call rotation. Each gets the Board role (never Admin).
// Usage: DEV_LOCAL=1 DATABASE_URL=postgres://…@127.0.0.1:<port>/<db> node scripts/dev/seed-board.mjs
// Sends nothing: local mode records each invite in the board outbox as "logged" (never sent).
import { assertLocalDev } from '../../packages/school/src/dev/local-guard.ts';

assertLocalDev();
const { addBoardMember, saveRotationOrder, listBoardMembers, db } = await import('../../packages/school/src/index.ts');
const { DEV_ACCOUNTS } = await import('../../packages/school/src/dev/accounts.ts');
const FAKE = [
	['Jordan Hale', 'board1@example.com'], ['Casey Moreno', 'board2@example.com'],
	['Riley Chen', 'board3@example.com'], ['Taylor Brooks', 'board4@example.com'],
	[DEV_ACCOUNTS.board.name, DEV_ACCOUNTS.board.email],
];
const ids = [];
for (const [name, email] of FAKE) {
	const added = await addBoardMember({ name, email, by: 'dev-seed', superAdmin: true });
	if (!added.ok) throw new Error(added.error);
	ids.push(added.id);
}
await saveRotationOrder(ids);
console.log((await listBoardMembers()).map((member) => `${member.name} <${member.email}> admin=${member.admin} board=${member.board}`).join('\n'));
await db().end({ timeout: 1 });

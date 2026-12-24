// Shared by the Railway cron scripts: run once, close the database, exit. Railway skips the next run
// while a previous one is still going, so a script must never be left holding a connection open.
import { pathToFileURL } from 'node:url';
import { closeDb } from '../../packages/school/src/db.ts';

export const log = (job, fields) => console.log(JSON.stringify({ at: new Date().toISOString(), job, ...fields }));

/** Runs `task` only when `moduleUrl` is the script Node was started with; importing it (tests) does nothing. */
export async function runCron(moduleUrl, job, task) {
	if (!process.argv[1] || moduleUrl !== pathToFileURL(process.argv[1]).href) return;
	let code = 0;
	try {
		log(job, { level: 'info', ...await task() });
	} catch (error) {
		code = 1;
		// Message only: a driver error object can carry connection details.
		console.error(JSON.stringify({ at: new Date().toISOString(), job, level: 'error', message: error instanceof Error ? error.message : String(error) }));
	} finally {
		await closeDb().catch(() => undefined);
	}
	process.exit(code);
}

/**
 * The scheduled time this run stands for: the latest hh:`minute` at or before `now`.
 * The digest and catch-up checks compare to the exact minute, but Railway starts a container up to
 * minutes after its schedule, so they are asked about the scheduled time, not the actual one.
 */
export function scheduledSlot(minute, now = new Date()) {
	const slot = new Date(now);
	slot.setUTCMinutes(minute, 0, 0);
	if (slot > now) slot.setUTCHours(slot.getUTCHours() - 1);
	return slot;
}

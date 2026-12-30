// Railway cron, 17 * * * * (UTC). The paced ClassReach pull, run here instead of queued to a background function.
// CLASSREACH_SYNC_ENABLED must be exactly "true", as on Netlify: the NucBox runner does the pull today
// (docs/classreach-runner.md) and both must not run at once.
import { classReachSyncEnabled, logClassReach, readClassReachEnv } from '../../packages/school/src/classreach.ts';
import { runClassReachSync } from '../../packages/school/src/classreach-run.ts';
import { runCron } from './lib.mjs';

const SYNC_BUDGET_MS = 14 * 60 * 1000;
const TIMED_OUT = 'ClassReach sync timed out';

export async function run() {
	if (!classReachSyncEnabled(readClassReachEnv())) return { skipped: 'disabled' };
	let timer;
	try {
		const result = await Promise.race([
			runClassReachSync(),
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(TIMED_OUT)), SYNC_BUDGET_MS); }),
		]);
		// runClassReachSync logs and alerts on its own failures, then returns this.
		if (result?.reason === 'failed') throw new Error('ClassReach sync failed');
		return { ...result };
	} catch (error) {
		if (error instanceof Error && error.message === TIMED_OUT) logClassReach('error', 'classreach_sync_failed', { message: TIMED_OUT, events: 0, people: 0 });
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

await runCron(import.meta.url, 'classreach-sync', run);

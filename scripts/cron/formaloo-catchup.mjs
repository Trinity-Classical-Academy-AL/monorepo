// Railway cron, 30 11,12 * * * (UTC). Same job as portal/netlify/functions/formaloo-catchup.ts:
// a full Formaloo pull at 6:30 AM Central; the other UTC hour is skipped.
import { formalooCatchupDue } from '../../packages/school/src/incoming/digest.ts';
import { syncFormaloo } from '../../packages/school/src/incoming/formaloo.ts';
import { incomingWritesAllowed } from '../../packages/school/src/incoming/model.ts';
import { runCron, scheduledSlot } from './lib.mjs';

export async function run() {
	if (!incomingWritesAllowed()) return { skipped: 'not-production' };
	if (!formalooCatchupDue(scheduledSlot(30))) return { skipped: 'outside-schedule' };
	const result = await syncFormaloo({ full: true });
	if ('error' in result) throw new Error(`Formaloo pull failed: ${result.error}`);
	return { ...result };
}

await runCron(import.meta.url, 'formaloo-catchup', run);

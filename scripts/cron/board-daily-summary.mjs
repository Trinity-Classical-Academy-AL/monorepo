// Railway cron, 0 12,13 * * * (UTC). Same job as portal/netlify/functions/board-daily-summary.ts:
// both hours sweep the outbox; only the one in the 7 AM Central hour sends the summary, once per date.
import { boardSummaryDue, runBoardDailySummary, sweepBoardOutbox } from '../../packages/school/src/board.ts';
import { log, runCron } from './lib.mjs';

const JOB = 'board-daily-summary';

export async function run() {
	let swept = null;
	let sweepError = '';
	try {
		swept = await sweepBoardOutbox();
	} catch (error) {
		// A failed sweep must not cost the board its summary; the run still ends as failed.
		sweepError = error instanceof Error ? error.message : 'unknown';
	}
	const summary = boardSummaryDue() ? await runBoardDailySummary() : { skipped: 'outside-schedule' };
	if (sweepError) {
		log(JOB, { level: 'info', ...summary });
		throw new Error(`Outbox sweep failed: ${sweepError}`);
	}
	return { ...summary, swept };
}

await runCron(import.meta.url, JOB, run);

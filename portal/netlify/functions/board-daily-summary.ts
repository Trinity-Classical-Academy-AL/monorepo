// Board daily summary at 7:00 AM Central, to the on-call board member only.
//
// Netlify cron is UTC and ignores daylight saving, so this runs at two UTC hours and only the run
// in the 7 o'clock America/Chicago hour proceeds (boardSummaryDue):
//   CST (UTC-6, early Nov to mid Mar): 12:00 UTC = 6:00 AM (skipped), 13:00 UTC = 7:00 AM (runs)
//   CDT (UTC-5, mid Mar to early Nov): 12:00 UTC = 7:00 AM (runs),   13:00 UTC = 8:00 AM (skipped)
// runBoardDailySummary is once per Central date (outbox key daily-summary:<date>), so a retry or a
// second instance sends nothing. It records "skipped" when no one is on call or nothing happened in
// the last 24 hours. Real sending needs production (CONTEXT=production or INCOMING_PRODUCTION=yes) and
// RESEND_API_KEY; BOARD_EMAILS=off turns it off. See docs/board-rotation-design.md.
// Each invocation (both hours) also sweeps the outbox: sends queued rows a crash left behind (still at
// most once) and marks sends interrupted mid-flight as failed (never resent).
import { boardSummaryDue, runBoardDailySummary, sweepBoardOutbox } from '../../../packages/school/src/board.ts';
import { netlifyScheduledOff } from '../../../packages/school/src/netlify-scheduled.ts';
export default async function boardDailySummary() {
 const off = netlifyScheduledOff('board-daily-summary');
 if (off) return off;
 let swept = {};
 try { swept = await sweepBoardOutbox(); }
 catch (error) { console.error('[board] outbox sweep failed', error); }
 if (!boardSummaryDue()) return Response.json({skipped:'outside-schedule',swept});
 try { return Response.json({...await runBoardDailySummary(),swept}); }
 catch (error) { console.error('[board] daily summary failed', error); return Response.json({error:'summary-failed'},{status:500}); }
}
export const config = { schedule: '0 12,13 * * *' };

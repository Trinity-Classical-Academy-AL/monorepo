// Railway cron, 0 12,13 * * 1-5 (UTC). Same job as portal/netlify/functions/incoming-digest.ts:
// the 7 AM Central weekday digest, at most once a day.
import { runIncomingDigest } from '../../packages/school/src/incoming/digest.ts';
import { runCron, scheduledSlot } from './lib.mjs';

export const run = () => runIncomingDigest({ now: scheduledSlot(0) });

await runCron(import.meta.url, 'incoming-digest', run);

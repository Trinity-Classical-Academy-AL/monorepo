import { runIncomingDigest } from '../../../packages/school/src/incoming/digest.ts';
import { netlifyScheduledOff } from '../../../packages/school/src/netlify-scheduled.ts';
export default async function incomingDigest() {
 const off = netlifyScheduledOff('incoming-digest');
 if (off) return off;
 return Response.json(await runIncomingDigest());
}
export const config = { schedule: '0 12,13 * * 1-5' };

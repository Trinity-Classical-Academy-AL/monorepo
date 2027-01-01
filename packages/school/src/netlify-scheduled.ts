import { logPortalEvent } from './log.ts';

/**
 * The off switch for every function in portal/netlify/functions, for when Railway cron runs the jobs
 * (docs/railway-migration.md). NETLIFY_SCHEDULED_OFF=1 (or true) returns the response to send instead of
 * doing any work; any other value returns null. Call it first. The Railway scripts never read it.
 */
export function netlifyScheduledOff(job: string): Response | null {
	if (!['1', 'true'].includes((process.env['NETLIFY_SCHEDULED_OFF'] ?? '').trim().toLowerCase())) return null;
	logPortalEvent('info', 'netlify_scheduled_skipped', { job, reason: 'NETLIFY_SCHEDULED_OFF is set' });
	return Response.json({ skipped: 'netlify-scheduled-off' });
}

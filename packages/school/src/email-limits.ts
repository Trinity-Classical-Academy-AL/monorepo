import { db, dbReady } from './db.ts';
import type { EmailResult } from './email.ts';

/**
 * Limits on emails anyone can ask us to send to an address they type: the setup / sign-in link and
 * the password reset link. Counted in auth_attempts, per address and per client IP, each with a
 * 15-minute and a rolling 24-hour limit. Callers answer a refusal exactly as they answer a send.
 *
 * Per IP, `standard` is for the US and for callers whose country isn't known: many families can share
 * one address, such as the school's Wi-Fi. `abroad` is for any other country. Sign-in and reset
 * emails are counted apart.
 */
export const EMAIL_LIMITS = {
	address: {
		signin: { quarterHour: 1, day: 3 },
		reset: { quarterHour: 3, day: 6 },
	},
	ip: {
		standard: { quarterHour: 30, day: 100 },
		abroad: { quarterHour: 5, day: 20 },
	},
} as const;

/** Who is asking: their address, and their two-letter country code ('' when unknown). */
export type EmailCaller = { ip?: string; country?: string };

/**
 * Take a place under the limits before sending, or null when there is none. Counting and recording
 * happen under one lock, so simultaneous posts can't both take the last place. Call settle with the
 * send's result (null when it threw): nothing counts where there is no mail service, and a send that
 * failed doesn't count against the address, so that person can try again at once.
 */
export async function reserveEmail(purpose: keyof typeof EMAIL_LIMITS.address, address: string, { ip = '', country = '' }: EmailCaller = {}): Promise<{ settle(result: EmailResult | null): Promise<void> } | null> {
	await dbReady();
	const places = [
		{ kind: `${purpose}-email-address`, key: address, limit: EMAIL_LIMITS.address[purpose] },
		...(ip ? [{ kind: `${purpose}-email-ip`, key: ip, limit: EMAIL_LIMITS.ip[!country || country === 'US' ? 'standard' : 'abroad'] }] : []),
	];
	const ids = await db().begin(async (tx) => {
		await tx`select pg_advisory_xact_lock(hashtext(${`${purpose}-email`}))`;
		for (const { kind, key, limit } of places) {
			const [count] = await tx`
				select count(*)::int as day, (count(*) filter (where created_at > now() - interval '15 minutes'))::int as quarter_hour
				from auth_attempts where kind = ${kind} and key = ${key} and created_at > now() - interval '24 hours'`;
			if (count.quarter_hour >= limit.quarterHour || count.day >= limit.day) return null;
		}
		const taken: string[] = [];
		for (const { kind, key } of places) {
			const [row] = await tx`insert into auth_attempts (kind, key) values (${kind}, ${key}) returning id`;
			taken.push(String(row.id));
		}
		return taken;
	});
	if (!ids) return null;
	return {
		async settle(result) {
			if (result?.delivered) return;
			const noService = result?.reason === 'dev-local' || result?.reason === 'resend-not-configured';
			await db()`delete from auth_attempts where id in ${db()(noService ? ids : ids.slice(0, 1))}`;
		},
	};
}

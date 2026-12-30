// Simulate one Formaloo "Request an Interview" submission on a LOCAL database, through the real
// ingest path (syncFormaloo -> parseFormalooRow -> upsertIncoming -> on-call board email).
// Formaloo is never called: fetch is a stub that returns one fake @example.com row.
// Usage: DEV_LOCAL=1 DATABASE_URL=postgres://…@127.0.0.1:<port>/<db> node scripts/dev/simulate-interview.mjs [slug]
import { assertLocalDev } from '../../packages/school/src/dev/local-guard.ts';

assertLocalDev();
const { syncFormaloo } = await import('../../packages/school/src/incoming/formaloo.ts');
const { db } = await import('../../packages/school/src/db.ts');
const slug = process.argv[2] || `sim-${Date.now()}`;
const row = {
	slug, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
	data: {
		y4UJkoxY: 'Avery', giNT8gN9: 'Sample', WYuab4Hy: `avery.sample+${slug}@example.com`, tE1IvVQs: '(205) 555-0142',
		PHzRpXmW: '2027-28', sVTtfsSQ: [{ WzjCTEH2: 'Milo Sample', aFOckYce: '2nd grade', qmLottiR: 'Homeschool' }, { WzjCTEH2: 'Ivy Sample', aFOckYce: 'Kindergarten', qmLottiR: '' }],
	},
};
const stub = async (url) => {
	if (String(url).includes('authorization-token')) return Response.json({ authorization_token: 'stub' });
	return Response.json({ data: { rows: [row], next: null } });
};
const env = { ...process.env, FORMALOO_API_KEY: 'stub-not-a-key', FORMALOO_API_SECRET: 'stub-not-a-secret' };
console.log(await syncFormaloo({ env, full: false, fetch: stub }));
const [saved] = await db()`select id, name, email from inquiries where external_source = 'formaloo' and external_id = ${slug}`;
console.log('inquiry', saved);
console.log(await db()`select kind, to_email, subject, status from board_outbox where related_id = ${String(saved?.id ?? '')}`);
await db().end({ timeout: 1 });

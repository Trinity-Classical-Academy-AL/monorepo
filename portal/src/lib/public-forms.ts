import { randomUUID } from 'node:crypto';
import { incomingWritesAllowed, logPortalEvent, recordAttempt, tooManyAttempts } from '@tca/school';
import { parseWebsiteSubmission } from '../../../packages/school/src/incoming/netlify.ts';
import { upsertIncoming } from '../../../packages/school/src/incoming/repository.ts';
import { clientKey } from './security.ts';

const MAX_BYTES = 32 * 1024;
/** Per address in 15 minutes. Higher than sign-in: a school or church shares one address. */
const LIMIT = 20;

type Dependencies = {
	env?: Record<string, string | undefined>;
	upsert?: typeof upsertIncoming;
	limited?: typeof tooManyAttempts;
	record?: typeof recordAttempt;
};

const answer = (body: Record<string, unknown>, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

async function readFields(request: Request): Promise<Record<string, unknown> | null> {
	const type = request.headers.get('content-type')?.toLowerCase() ?? '';
	const body = await request.text();
	if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(body));
	if (!type.includes('application/json')) return null;
	try {
		const value: unknown = JSON.parse(body);
		return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

/** The website's contact and newsletter forms, saved to Families like the Netlify Forms webhook does. */
export async function handlePublicForm(request: Request, deps: Dependencies = {}): Promise<Response> {
	const env = deps.env ?? process.env;
	if (Number(request.headers.get('content-length') ?? 0) > MAX_BYTES) return answer({ error: 'That message is too long.' }, 413);
	try {
		const fields = await readFields(request);
		if (!fields) return answer({ error: 'Send the form as JSON.' }, 400);
		// A filled honeypot gets the same answer as a real message, and nothing is saved.
		if (String(fields['bot-field'] ?? '').trim()) return answer({ ok: true });
		const formName = fields.formName || fields['form-name'];
		if (formName !== 'contact' && formName !== 'newsletter') return answer({ error: 'Unknown form.' }, 400);
		const submission = parseWebsiteSubmission(fields, `web-${randomUUID()}`);
		if (!submission) return answer({ error: 'Enter an email address like name@example.com.', fields: { email: 'Enter an email address like name@example.com.' } }, 400);
		if (!incomingWritesAllowed(env)) {
			// Expected on previews. In production it means INCOMING_PRODUCTION=yes is missing and messages are being lost.
			logPortalEvent('warn', 'public_form_not_saved', { form: formName, reason: 'not-production' });
			return answer({ ok: true, skipped: 'not-production' });
		}
		const key = clientKey(request);
		if (await (deps.limited ?? tooManyAttempts)('website-form', key, LIMIT)) return answer({ error: 'Too many tries. Wait 15 minutes and try again.' }, 429);
		await (deps.record ?? recordAttempt)('website-form', key);
		await (deps.upsert ?? upsertIncoming)(submission, { env });
		return answer({ ok: true });
	} catch (error) {
		logPortalEvent('error', 'public_form_failed', { message: error instanceof Error ? error.message : 'unknown' });
		return answer({ error: 'We could not save that just now. Please try again.' }, 500);
	}
}

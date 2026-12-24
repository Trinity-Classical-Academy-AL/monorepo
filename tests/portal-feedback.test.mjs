import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { FEEDBACK_SCREENSHOT_MAX, readFeedbackScreenshot, sanitizeFeedbackMetadata, sanitizeFeedbackUrl } from '@tca/school';
import { feedbackAllowed } from '../portal/src/lib/feedback-limit.ts';
import { boardAllows } from '../portal/src/lib/board-access.ts';
import { studentPathAllowed } from '../portal/src/lib/security.ts';

// The portal's feedback button: what is kept, who it is from, and who may read it. The database
// parts run only against a loopback Postgres, whatever DATABASE_URL says.
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const local = !!process.env.DATABASE_URL && ['127.0.0.1', 'localhost'].includes(new URL(process.env.DATABASE_URL).hostname);
const skip = local ? false : 'needs DATABASE_URL on a local, disposable Postgres';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const dataUrl = (bytes, mime = 'image/png') => `data:${mime};base64,${bytes.toString('base64')}`;
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlLWhlcmU';

after(async () => { if (local) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });

test('addresses lose every secret parameter and keep the rest', () => {
	for (const name of ['token', 'code', 'password', 'passwd', 'secret', 'key', 'auth', 'session', 'cookie', 'csrf', 'sig', 'signature', 'apikey', 'api_key', 'access_token', 'refresh_token', 'id_token', 'TOKEN', 'resetToken', 'x-api-key']) {
		assert.equal(sanitizeFeedbackUrl(`https://portal.example.com/g?tab=forms&${name}=hunter2`), 'https://portal.example.com/g?tab=forms', name);
	}
	assert.equal(sanitizeFeedbackUrl('/admin/families?tab=all&family=abc'), '/admin/families?tab=all&family=abc');
	assert.equal(sanitizeFeedbackUrl('https://user:pw@portal.example.com/g'), 'https://portal.example.com/g');
	assert.doesNotMatch(sanitizeFeedbackUrl('https://portal.example.com/?next=%2Freset%3Ftoken%3Dhunter2'), /hunter2/);
	assert.doesNotMatch(sanitizeFeedbackUrl(`https://portal.example.com/x?state=${JWT}`), /eyJ/);
	for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'not a url', '', '//evil.example.com/x']) assert.equal(sanitizeFeedbackUrl(bad), '', bad);
});

test('token-like hashes go; headings keep theirs', () => {
	const base = 'https://portal.example.com/documents/handbook';
	for (const hash of ['access_token=hunter2&type=bearer', JWT, 'a8f3kd93jf83kd93jf83kd93']) assert.equal(sanitizeFeedbackUrl(`${base}#${hash}`), base, hash);
	assert.equal(sanitizeFeedbackUrl(`${base}#4-2-attendance-policy-and-procedures`), `${base}#4-2-attendance-policy-and-procedures`);
});

test('metadata drops secret keys, redacts secrets in text, and is capped', () => {
	const cleaned = sanitizeFeedbackMetadata({
		userAgent: 'Mozilla/5.0', password: 'hunter2', apiToken: 'hunter2', Cookie: 'hunter2', Authorization: 'hunter2', csrf: 'hunter2', nested: { clientSecret: 'hunter2', fine: 1 },
		recentErrors: Array.from({ length: 30 }, (_, i) => ({ message: `n${i} Bearer abcdef123456 ${JWT} tca_family=hunter2; tca_csrf=hunter2 password: hunter2 https://x.example.com/a?token=hunter2` })),
		failedRequests: Array.from({ length: 30 }, (_, i) => ({ url: `https://x.example.com/${i}?code=hunter2`, status: 500, headers: { authorization: 'hunter2' } })),
		long: 'x'.repeat(50_000), nul: 'a\u0000b\ud800c',
	});
	const text = JSON.stringify(cleaned);
	assert.doesNotMatch(text, /hunter2|eyJ|abcdef123456/);
	assert.deepEqual(cleaned.nested, { fine: 1 });
	assert.equal(cleaned.userAgent, 'Mozilla/5.0');
	assert.equal(cleaned.recentErrors.length, 20);
	assert.match(cleaned.recentErrors.at(-1).message, /^n29 /, 'the newest are kept');
	assert.equal(cleaned.failedRequests.length, 20);
	assert.equal(cleaned.failedRequests.at(-1).url, 'https://x.example.com/29');
	assert.ok(cleaned.long.length <= 1000);
	assert.equal(cleaned.nul, 'abc');
	for (const raw of [null, 'text', 5, ['a']]) assert.deepEqual(sanitizeFeedbackMetadata(raw), {});
});

test('screenshots must be a real PNG, JPEG or WebP of 2 MB or less', () => {
	assert.deepEqual(readFeedbackScreenshot(dataUrl(PNG)), { data: PNG, mime: 'image/png' });
	const large = Buffer.concat([PNG, Buffer.alloc(FEEDBACK_SCREENSHOT_MAX)]);
	assert.match(readFeedbackScreenshot(dataUrl(large)).error, /larger than 2 MB/);
	assert.match(readFeedbackScreenshot(dataUrl(PNG, 'image/svg+xml')).error, /not a PNG/);
	assert.match(readFeedbackScreenshot(dataUrl(Buffer.from('<script>'))).error, /not a valid image/);
	assert.match(readFeedbackScreenshot({}).error, /not an image/);
});

test('the rate limit counts per address, then lets go; 0 turns it off', () => {
	const key = randomUUID();
	for (let i = 0; i < 12; i++) assert.equal(feedbackAllowed(key, 1000 + i, 12), true);
	assert.equal(feedbackAllowed(key, 2000, 12), false);
	assert.equal(feedbackAllowed(randomUUID(), 2000, 12), true);
	assert.equal(feedbackAllowed(key, 1000 + 11 * 60_000, 12), true);
	for (let i = 0; i < 40; i++) assert.equal(feedbackAllowed(key, 1, 0), true);
});

test('students may send feedback; Board may not read it', () => {
	assert.equal(studentPathAllowed('/api/feedback'), true);
	assert.equal(studentPathAllowed('/admin/api/feedback'), false);
	for (const path of ['/admin/api/feedback', `/admin/api/feedback/${randomUUID()}`, `/admin/api/feedback/${randomUUID()}/screenshot`]) {
		for (const method of ['GET', 'POST', 'PATCH']) assert.equal(boardAllows({ path, method, action: 'note' }), false, `${method} ${path}`);
	}
});

test('every layout has the button; it stays out of the picture, print and the way of sheets', () => {
	for (const layout of ['PortalLayout', 'AuthLayout', 'SignLayout']) assert.match(read(`portal/src/layouts/${layout}.astro`), /<FeedbackWidget csrf=\{csrf\}/, layout);
	const widget = read('portal/src/components/FeedbackWidget.astro');
	assert.match(widget, /data-feedback-ignore="true"/);
	assert.match(widget, /role="dialog"/);
	assert.match(widget, /@media print/);
	assert.ok(Number(/\.fb \{[^}]*z-index: (\d+)/.exec(widget)[1]) < 40, 'below .ov');
	const script = read('portal/src/scripts/feedback.ts');
	assert.doesNotMatch(script, /from ['"]modern-screenshot|MediaRecorder|getUserMedia|getDisplayMedia/);
	assert.match(script, /import\('\.\/feedback-capture\.ts'\)/, 'the drawing library loads on demand');
	assert.doesNotMatch(read('packages/school/src/feedback-schema.ts'), /\b(drop|alter|delete|truncate)\b(?! set null)/i, 'additive only');
});

test('reports round-trip through the database, without image bytes in lists', { skip }, async (t) => {
	const { db, dbReady, createPortalFeedback, listPortalFeedback, getPortalFeedback, getPortalFeedbackScreenshot, updatePortalFeedbackStatus } = await import('@tca/school');
	await dbReady();
	const familyId = randomUUID(), email = `fb-${familyId}@example.com`, ids = [];
	t.after(async () => { await db()`delete from portal_feedback where id in ${db()(ids)}`; await db()`delete from families where id = ${familyId}`; });
	await db()`insert into families (id, name, email, phone, password_hash) values (${familyId}, 'Fake Family', ${email}, '', '')`;
	const made = await createPortalFeedback({
		message: '  The button is broken  ', voiceTranscript: 'is broken', pageUrl: 'https://portal.example.com/g/forms?tab=all&token=hunter2', pageTitle: 'Forms',
		screenshot: { data: PNG, mime: 'image/png' }, familyId, submitterEmail: email, submitterName: 'Fake Family', submitterRoles: ['guardian', 'staff'], metadata: { viewport: { width: 390, height: 844 }, token: 'hunter2' },
	});
	ids.push(made.id);
	assert.deepEqual([made.status, made.screenshotStatus], ['new', 'captured']);
	const item = await getPortalFeedback(made.id);
	assert.equal(item.message, 'The button is broken');
	assert.equal(item.pageUrl, 'https://portal.example.com/g/forms?tab=all');
	assert.equal(item.pagePath, '/g/forms');
	assert.deepEqual(item.submitterRoles, ['guardian', 'staff']);
	assert.deepEqual(item.metadata, { viewport: { width: 390, height: 844 } });
	assert.equal(item.screenshotBytes, PNG.length);
	assert.ok(!Object.values(item).some((value) => Buffer.isBuffer(value)), 'no bytes');
	const shot = await getPortalFeedbackScreenshot(made.id);
	assert.ok(shot.data.equals(PNG));
	assert.equal(shot.mime, 'image/png');

	const second = await createPortalFeedback({ message: 'No picture', pageUrl: '/home', screenshotStatus: 'failed', screenshotError: 'Too slow' });
	ids.push(second.id);
	assert.equal(second.screenshotStatus, 'failed');
	assert.equal(await getPortalFeedbackScreenshot(second.id), null);
	const mine = (await listPortalFeedback({ status: 'new', limit: 200 })).filter((row) => ids.includes(row.id));
	assert.deepEqual(mine.map((row) => row.id), [second.id, made.id], 'newest first');

	const held = await updatePortalFeedbackStatus(made.id, { status: 'needs_review', triageNotes: 'Touches sign-in' });
	assert.deepEqual([held.status, held.triageNotes], ['needs_review', 'Touches sign-in']);
	assert.equal((await updatePortalFeedbackStatus(made.id, { status: 'shipped' })).triageNotes, 'Touches sign-in', 'notes stay when left out');
	await assert.rejects(updatePortalFeedbackStatus(made.id, { status: 'done' }), /Unknown feedback status/);
	assert.equal(await getPortalFeedback('not-an-id'), null);
	assert.equal(await updatePortalFeedbackStatus(randomUUID(), { status: 'shipped' }), null);
	await assert.rejects(createPortalFeedback({ message: '   ', pageUrl: '/' }), /needs a message/);

	await db()`delete from families where id = ${familyId}`;
	const kept = await getPortalFeedback(made.id);
	assert.equal(kept.familyId, null, 'a removed family leaves its report');
	assert.equal(kept.submitterEmail, email);

	// The command line, against the same rows.
	const dir = mkdtempSync(join(tmpdir(), 'feedback-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cli = (...args) => spawnSync(process.execPath, ['scripts/feedback-queue.mjs', ...args], { cwd: root, encoding: 'utf8', env: process.env });
	const listed = cli('list', '--status', 'shipped', '--limit', '200', '--json');
	assert.equal(listed.status, 0, listed.stderr);
	assert.ok(JSON.parse(listed.stdout).some((row) => row.id === made.id));
	const file = join(dir, 'out.png');
	const shown = cli('show', made.id, '--save-screenshot', file);
	assert.equal(shown.status, 0, shown.stderr);
	assert.match(shown.stdout, /The button is broken/);
	assert.ok(readFileSync(file).equals(PNG));
	assert.equal(cli('update', made.id, '--status', 'wont_fix', '--notes', 'Duplicate').status, 0);
	assert.deepEqual([(await getPortalFeedback(made.id)).status, (await getPortalFeedback(made.id)).triageNotes], ['wont_fix', 'Duplicate']);
	const wrong = cli('update', made.id, '--status', 'done');
	assert.equal(wrong.status, 1);
	const refused = spawnSync(process.execPath, ['scripts/feedback-queue.mjs', 'list'], { cwd: root, encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgres://someone:hunter2@127.0.0.1:1/nope' } });
	assert.equal(refused.status, 1);
	for (const run of [listed, shown, wrong, refused]) assert.doesNotMatch(run.stdout + run.stderr, /postgres:\/\/|hunter2|tca:tca/);
});

describe('over HTTP', { skip }, () => {
	const people = {}, sent = [], marker = randomUUID();
	let base, server, school, log = '';
	const freePort = () => new Promise((done) => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); }); });

	async function person(key, roles) {
		const id = randomUUID(), email = `fb-${key}-${marker}@example.com`;
		await school.db()`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${`Fake ${key}`}, ${email}, '', '', ${['prospect']})`;
		await school.getFamily(id);
		await school.db()`update family_emails set roles = ${roles}, verified_at = now() where email = ${email}`;
		people[key] = { id, email, cookie: `tca_family_session=${school.issueFamilySession(id, email)}` };
	}
	const call = (path, { as, method = 'GET', csrf = 'good', body, headers = {} } = {}) => fetch(base + path, {
		method, redirect: 'manual',
		headers: { cookie: [as && people[as].cookie, 'tca_csrf=good'].filter(Boolean).join('; '), ...(body ? { 'content-type': 'application/json' } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers },
		...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
	});
	async function post(body, options = {}) {
		const response = await call('/api/feedback', { method: 'POST', body: { message: `Hello ${marker}`, pageUrl: `${base}/`, ...body }, ...options });
		const answer = await response.json();
		if (answer.id) sent.push(answer.id);
		return { status: response.status, answer, item: answer.id ? await school.getPortalFeedback(answer.id) : null };
	}

	before(async () => {
		process.env.FAMILY_SESSION_SECRET ??= 'disposable-local-family-secret';
		school = await import('@tca/school');
		await school.dbReady();
		for (const [key, roles] of [['admin', ['admin']], ['staff', ['staff']], ['board', ['board']], ['family', []]]) await person(key, roles);
		const port = await freePort();
		base = `http://127.0.0.1:${port}`;
		server = spawn(process.execPath, [join(root, 'node_modules/astro/bin/astro.mjs'), 'dev', '--config', 'astro.local.config.mjs', '--host', '127.0.0.1', '--port', String(port)], {
			cwd: join(root, 'portal'), stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, DEV_LOCAL: '1', ASTRO_DEV_BACKGROUND: '0', DEV_ROLES_MENU: 'off', FEEDBACK_RATE_LIMIT: '0', RESEND_API_KEY: '', SCHOOL_NOTIFY_WEBHOOK_URL: '' },
		});
		for (const stream of [server.stdout, server.stderr]) stream.on('data', (chunk) => { log += chunk; });
		for (let attempt = 0; attempt < 120; attempt++) {
			if (server.exitCode !== null) break;
			if (await fetch(`${base}/health`).then((response) => response.ok, () => false)) return;
			await new Promise((done) => setTimeout(done, 250));
		}
		throw new Error(`The portal did not start:\n${log.slice(-1500)}`);
	});
	after(async () => {
		server?.kill('SIGTERM');
		if (sent.length) await school.db()`delete from portal_feedback where id in ${school.db()(sent)}`;
		for (const { id } of Object.values(people)) { await school.db()`delete from family_emails where family_id = ${id}`; await school.db()`delete from families where id = ${id}`; }
	});

	test('anyone on a portal page can send, with the page’s token', async () => {
		const page = await call('/', { headers: { cookie: '' } });
		const token = /tca_csrf=([^;]+)/.exec(page.headers.getSetCookie().join('\n'))?.[1];
		assert.ok(token, 'a signed-out page sets the token');
		assert.ok((await page.text()).includes(`data-csrf="${token}"`), 'and gives it to the button');
		const { status, answer, item } = await post({ screenshotDataUrl: dataUrl(PNG) }, { csrf: token, headers: { cookie: `tca_csrf=${token}` } });
		assert.equal(status, 201);
		assert.deepEqual([answer.ok, answer.screenshotStatus], [true, 'captured']);
		assert.deepEqual([item.familyId, item.submitterEmail, item.submitterName, item.submitterRoles], [null, '', '', []]);
		assert.equal((await post({ csrf: 'good' }, { csrf: null })).status, 201, 'the token may ride in the body');
	});

	test('no token, a wrong one, another site, or no message: refused', async () => {
		assert.equal((await post({}, { csrf: null })).status, 403);
		assert.equal((await post({}, { csrf: 'wrong' })).status, 403);
		assert.equal((await call('/api/feedback', { method: 'POST', body: { message: 'x' }, headers: { origin: 'https://evil.example.com' } })).status, 403);
		assert.equal((await post({ message: '   ' })).status, 400);
		assert.equal((await post({ message: 'x'.repeat(5001) })).status, 400);
		assert.equal((await call('/api/feedback', { method: 'POST', body: '{broken' })).status, 400);
	});

	test('who sent it is the session, whatever the browser claims', async () => {
		const spoof = { familyId: people.admin.id, submitterEmail: people.admin.email, submitterName: 'Boss', submitterRoles: ['admin'], email: people.admin.email, role: 'admin', roles: ['admin'],
			metadata: { roles: ['admin'], email: people.admin.email, userAgent: 'Test' } };
		const signedOut = (await post(spoof)).item;
		assert.deepEqual([signedOut.familyId, signedOut.submitterEmail, signedOut.submitterName, signedOut.submitterRoles], [null, '', '', []]);
		assert.deepEqual(signedOut.metadata, { userAgent: 'Test' });
		const family = (await post(spoof, { as: 'family' })).item;
		assert.deepEqual([family.familyId, family.submitterEmail, family.submitterName], [people.family.id, people.family.email, 'Fake family']);
		assert.ok(!family.submitterRoles.includes('admin'));
		assert.ok((await post({}, { as: 'staff' })).item.submitterRoles.includes('staff'));
	});

	test('a broken, oversized or missing picture still saves the report', async () => {
		const oversized = dataUrl(Buffer.concat([PNG, Buffer.alloc(FEEDBACK_SCREENSHOT_MAX)]));
		for (const [body, error] of [[{ screenshotDataUrl: 'data:text/html;base64,aGk=' }, /not a PNG/], [{ screenshotDataUrl: oversized }, /larger than 2 MB/], [{ screenshotStatus: 'failed', screenshotError: 'Canvas failed' }, /Canvas failed/], [{ screenshotStatus: 'captured' }, /No screenshot/]]) {
			const { status, answer, item } = await post(body);
			assert.deepEqual([status, answer.screenshotStatus, item.screenshotStatus], [201, 'failed', 'failed']);
			assert.match(item.screenshotError, error);
		}
	});

	test('addresses are cleaned, and must be this portal’s', async () => {
		assert.equal((await post({ pageUrl: `${base}/reset?token=hunter2&a=1` })).item.pageUrl, `${base}/reset?a=1`);
		assert.equal((await post({ pageUrl: 'https://evil.example.com/x' })).item.pageUrl, `${base}/`);
	});

	test('reports can’t be read from the open address', async () => {
		for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await call('/api/feedback', { method })).status, 405, method);
	});

	test('only admins read or change reports', async () => {
		const { answer: { id } } = await post({ screenshotDataUrl: dataUrl(PNG) }, { as: 'family' });
		const paths = ['/admin/api/feedback', `/admin/api/feedback/${id}`, `/admin/api/feedback/${id}/screenshot`];
		for (const path of paths) {
			assert.equal((await call(path)).status, 401, `signed out ${path}`);
			for (const as of ['family', 'staff', 'board']) assert.equal((await call(path, { as })).status, 403, `${as} ${path}`);
			assert.equal((await call(path, { as: 'admin' })).status, 200, `admin ${path}`);
		}
		const patch = (options) => call(paths[1], { method: 'PATCH', body: { status: 'needs_review', triageNotes: 'Ask Bryant' }, ...options });
		assert.equal((await patch({})).status, 401);
		for (const as of ['family', 'staff', 'board']) assert.equal((await patch({ as })).status, 403, as);
		assert.equal((await patch({ as: 'admin', csrf: 'wrong' })).status, 403);
		assert.equal((await patch({ as: 'admin', headers: { origin: 'https://evil.example.com' } })).status, 403);
		assert.equal((await school.getPortalFeedback(id)).status, 'new', 'nothing changed yet');
		assert.equal((await patch({ as: 'admin', body: { status: 'done' } })).status, 400);
		assert.equal((await (await patch({ as: 'admin' })).json()).feedback.triageNotes, 'Ask Bryant');

		const list = await (await call('/admin/api/feedback?status=needs_review&limit=200', { as: 'admin' })).json();
		assert.equal(list.feedback.find((item) => item.id === id).screenshotUrl, paths[2]);
		assert.equal((await call('/admin/api/feedback?status=nope', { as: 'admin' })).status, 400);
		assert.equal((await call(`/admin/api/feedback/${randomUUID()}`, { as: 'admin' })).status, 404);
		const image = await call(paths[2], { as: 'admin' });
		assert.equal(image.headers.get('content-type'), 'image/png');
		assert.equal(image.headers.get('cache-control'), 'private, no-store');
		assert.ok(Buffer.from(await image.arrayBuffer()).equals(PNG));
	});
});

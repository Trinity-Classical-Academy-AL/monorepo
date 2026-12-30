import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

// The Railway path, added beside the Netlify one (docs/railway-migration.md). No network and no database:
// the bucket is a local HTTP server and database writes are stand-ins.

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');

/** Set (or, with undefined, unset) environment variables for one test. */
function withEnv(t, values) {
	for (const [key, value] of Object.entries(values)) {
		const old = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
	}
}
const NO_STORAGE = Object.fromEntries(['ADMISSIONS_STORE', 'BUCKET', 'S3_BUCKET', 'ENDPOINT', 'S3_ENDPOINT', 'ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY', 'REGION', 'AWS_REGION', 'S3_FORCE_PATH_STYLE', 'NETLIFY', 'FLYER_SITE_ID'].map((key) => [key, undefined]));
const NOT_DEPLOYED = Object.fromEntries(['CONTEXT', 'INCOMING_PRODUCTION', 'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID'].map((key) => [key, undefined]));

test('familySecret refuses the dev secret on any deployed site', async (t) => {
	const { familySecret } = await import('../packages/school/src/session.ts');
	withEnv(t, { ...NOT_DEPLOYED, FAMILY_SESSION_SECRET: undefined });
	assert.equal(familySecret(), 'dev-family-secret');
	for (const [key, value] of [['CONTEXT', 'production'], ['INCOMING_PRODUCTION', 'yes'], ['RAILWAY_ENVIRONMENT', 'preview'], ['RAILWAY_PROJECT_ID', 'p'], ['RAILWAY_SERVICE_ID', 's']]) {
		process.env[key] = value;
		assert.throws(() => familySecret(), { message: 'Set FAMILY_SESSION_SECRET on the family portal site.' }, key);
		process.env.FAMILY_SESSION_SECRET = 'real';
		assert.equal(familySecret(), 'real');
		delete process.env.FAMILY_SESSION_SECRET;
		delete process.env[key];
	}
});

test('local dev is refused when any Railway variable is present', async () => {
	const { isLocalDev } = await import('../packages/school/src/dev/local-guard.ts');
	const local = { DEV_LOCAL: '1', DATABASE_URL: 'postgres://dev:fake@localhost:55440/tca_dev' };
	assert.equal(isLocalDev(local), true);
	for (const key of ['RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_PUBLIC_DOMAIN', 'RAILWAY_PRIVATE_DOMAIN']) assert.equal(isLocalDev({ ...local, [key]: '' }), false, key);
});

test('database TLS and pool size', async () => {
	const { databaseSsl, databasePoolMax } = await import('../packages/school/src/db.ts');
	for (const [url, expected] of [
		['postgres://u:p@localhost:5432/tca', false],
		['postgres://u:p@127.0.0.1/tca', false],
		['postgres://u:p@[::1]:5432/tca', false],
		['postgresql://u:p@postgres.railway.internal:5432/railway', false],
		['postgresql://u:p@postgres.railway.internal:5432/railway?sslmode=require', 'require'],
		['postgres://u:p@db.example.com/tca?sslmode=disable', false],
		['postgres://u:p@db.example.com/tca?a=b&sslmode=disable', false],
		['postgres://u:p@localhost/tca?sslmode=verify-full', 'require'],
		['postgres://u:p@ep-cool-name-pooler.us-east-2.aws.neon.tech/tca?sslmode=require', 'require'],
		['postgres://u:p@ep-cool-name.us-east-2.aws.neon.tech/tca', 'require'],
		['postgres://u:p@shuttle.proxy.rlwy.net:12345/railway', 'require'],
		// Names that only look local, and a password that looks like a host.
		['postgres://u:p@localhost.example.com/tca', 'require'],
		['postgres://u:p@railway.internal.example.com/tca', 'require'],
		['postgres://u:x@localhost:1@db.example.com/tca', 'require'],
	]) assert.equal(databaseSsl(url), expected, url);
	assert.equal(databasePoolMax('5'), 5);
	for (const bad of [undefined, '', '0', '-2', '1.5', 'many']) assert.equal(databasePoolMax(bad), 1, String(bad));
});

test('storage backend: local file, then bucket, then Netlify Blobs, then local file', async () => {
	const { getS3Config, storageBackend } = await import('../packages/school/src/flyers.ts');
	const bucket = { BUCKET: 'b', ENDPOINT: 'https://t3.storageapi.dev', ACCESS_KEY_ID: 'a', SECRET_ACCESS_KEY: 's' };
	assert.equal(storageBackend({ ...bucket, ADMISSIONS_STORE: 'file', NETLIFY: 'true' }), 'file');
	assert.equal(storageBackend({ ...bucket, NETLIFY: 'true', FLYER_SITE_ID: 'x' }), 's3');
	assert.equal(storageBackend({ NETLIFY: 'true' }), 'netlify-blobs');
	assert.equal(storageBackend({ FLYER_SITE_ID: 'x' }), 'netlify-blobs');
	assert.equal(storageBackend({}), 'file');
	// Netlify functions run on Lambda, which sets AWS keys and a region by itself: not a bucket.
	assert.equal(storageBackend({ NETLIFY: 'true', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's', AWS_REGION: 'us-east-1' }), 'netlify-blobs');
	for (const key of Object.keys(bucket)) assert.equal(getS3Config({ ...bucket, [key]: '' }), null, key);
	assert.deepEqual(getS3Config(bucket), { bucket: 'b', endpoint: bucket.ENDPOINT, accessKeyId: 'a', secretAccessKey: 's', region: 'auto', forcePathStyle: false });
	assert.equal(getS3Config({ ...bucket, S3_FORCE_PATH_STYLE: 'true' }).forcePathStyle, true);
	assert.equal(getS3Config({ ...bucket, ENDPOINT: 'http://127.0.0.1:9000' }).forcePathStyle, true);
	assert.equal(getS3Config({ S3_BUCKET: 'b', S3_ENDPOINT: 'https://s3.example.com', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's', AWS_REGION: 'us-east-1' }).region, 'us-east-1');
});

test('bucket round trip: keys, metadata, missing objects, delete and real failures', async (t) => {
	const objects = new Map();
	let broken = false;
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const key = decodeURIComponent(new URL(request.url, 'http://x').pathname);
		if (broken) { response.writeHead(403, { 'content-type': 'application/xml' }); return response.end('<Error><Code>AccessDenied</Code></Error>'); }
		if (request.method === 'PUT') { objects.set(key, { body: Buffer.concat(chunks), headers: request.headers }); return response.end(); }
		if (request.method === 'DELETE') { objects.delete(key); response.statusCode = 204; return response.end(); }
		const found = objects.get(key);
		if (!found) { response.writeHead(404, { 'content-type': 'application/xml' }); return response.end('<Error><Code>NoSuchKey</Code></Error>'); }
		response.writeHead(200, { 'content-type': found.headers['content-type'], ...Object.fromEntries(Object.entries(found.headers).filter(([name]) => name.startsWith('x-amz-meta-'))) });
		response.end(found.body);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	withEnv(t, { ...NO_STORAGE, BUCKET: 'tca', ENDPOINT: `http://127.0.0.1:${server.address().port}`, ACCESS_KEY_ID: 'key', SECRET_ACCESS_KEY: 'secret' });
	const { deleteFlyerBytes, readFlyerBytes, readLegacyJson, saveFlyerBytes } = await import('../packages/school/src/flyers.ts');

	const bytes = new Uint8Array([0, 255, 37, 80, 68, 70]);
	const saved = await saveFlyerBytes(bytes, { name: 'Soirée 100% – été.pdf', contentType: 'application/pdf' });
	assert.match(saved.key, /^flyer\/[0-9a-f-]{36}$/);
	assert.equal(saved.size, 6);
	const stored = objects.get(`/tca/${saved.key}`);
	assert.deepEqual(new Uint8Array(stored.body), bytes);
	assert.equal(stored.headers['content-type'], 'application/pdf');
	assert.equal(stored.headers['x-amz-meta-contenttype'], 'application/pdf');
	assert.match(stored.headers['x-amz-meta-name'], /^[\x20-\x7e]+$/);
	const back = await readFlyerBytes(saved.key);
	assert.deepEqual(new Uint8Array(back.data), bytes);
	assert.equal(back.name, 'Soirée 100% – été.pdf');
	assert.equal(back.contentType, 'application/pdf');

	const doc = await saveFlyerBytes(bytes, { name: 'a.pdf', contentType: 'application/pdf' }, 'doc');
	assert.match(doc.key, /^doc\/[0-9a-f-]{36}$/);
	// Copied in by another tool: a plain, undecodable name still reads.
	objects.get(`/tca/${doc.key}`).headers['x-amz-meta-name'] = '100% plan.pdf';
	assert.equal((await readFlyerBytes(doc.key)).name, '100% plan.pdf');

	await deleteFlyerBytes(saved.key);
	assert.equal(await readFlyerBytes(saved.key), null);
	assert.equal(await readFlyerBytes('../secrets'), null);
	assert.equal(await readLegacyJson('banner'), null);
	broken = true;
	await assert.rejects(readFlyerBytes(doc.key), { name: 'AccessDenied' });
});

/** Header blocks of a _headers file, in order. */
function headerRules(text) {
	const rules = [];
	for (const line of text.split('\n')) {
		if (!line.trim() || line.startsWith('#')) continue;
		if (/^\s/.test(line)) { const at = line.indexOf(':'); rules.at(-1).values[line.slice(0, at).trim()] = line.slice(at + 1).trim(); }
		else rules.push({ for: line.trim(), values: {} });
	}
	return rules;
}

test('railway/website/_redirects matches netlify.toml', () => {
	const expected = parse(read('netlify.toml')).redirects.map((rule) => [rule.from, rule.to, `${rule.status}${rule.force ? '!' : ''}`]);
	const actual = read('railway/website/_redirects').split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(/\s+/));
	assert.equal(expected.length, 25);
	assert.deepEqual(actual, expected);
	assert.deepEqual(actual.filter((rule) => rule[2].endsWith('!')).map((rule) => rule[0]), ['/tour', '/tour/', '/handbook', '/handbook/']);
});

test('railway/website/_headers gives every path what netlify.toml gives it, when only the first match applies', () => {
	const config = parse(read('netlify.toml')).headers;
	const everywhere = config.find((rule) => rule.for === '/*').values;
	const rules = headerRules(read('railway/website/_headers'));
	assert.deepEqual(rules.map((rule) => rule.for), config.map((rule) => rule.for));
	assert.equal(rules.at(-1).for, '/*', 'the catch-all comes last');
	for (const [index, rule] of rules.entries()) assert.deepEqual(rule.values, { ...config[index].values, ...everywhere }, rule.for);
});

test('_headers and _redirects reach dist on Railway builds only, never on Netlify', async (t) => {
	for (const name of ['_headers', '_redirects']) assert.equal(existsSync(join(root, 'public', name)), false, name);
	const { default: config } = await import('../astro.config.mjs');
	const done = config.integrations.find((item) => item.name === 'railway-host-files').hooks['astro:build:done'];
	const built = async (env) => {
		withEnv(t, { ...NOT_DEPLOYED, NETLIFY: undefined, ...env });
		const dir = mkdtempSync(join(tmpdir(), 'tca-dist-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		await done({ dir: pathToFileURL(`${dir}/`), logger: { info() {} } });
		return readdirSync(dir).sort();
	};
	assert.deepEqual(await built({ NETLIFY: 'true' }), []);
	assert.deepEqual(await built({}), []);
	assert.deepEqual(await built({ NETLIFY: 'true', RAILWAY_PROJECT_ID: 'p' }), []);
	assert.deepEqual(await built({ RAILWAY_PROJECT_ID: 'p' }), ['_headers', '_redirects']);
});

test('publicApiUrl: same origin by default, the portal when PUBLIC_API_ORIGIN is set', async () => {
	const { hasExternalPublicApi, publicApiUrl, publicFormEndpoint } = await import('../src/lib/publicApi.ts');
	for (const origin of [undefined, '', '  ']) {
		assert.equal(publicApiUrl('/api/banner/flyer', origin), '/api/banner/flyer');
		assert.equal(hasExternalPublicApi(origin), false);
		assert.equal(publicFormEndpoint(origin), undefined);
	}
	const origin = ' https://portal.trinityclassical.academy/ ';
	assert.equal(publicApiUrl('/api/banner/flyer', origin), 'https://portal.trinityclassical.academy/api/public/banner/flyer');
	assert.equal(publicApiUrl('/api/public/tours', origin), 'https://portal.trinityclassical.academy/api/public/tours');
	assert.equal(hasExternalPublicApi(origin), true);
	assert.equal(publicFormEndpoint(origin), 'https://portal.trinityclassical.academy/api/public/forms');
});

test('every public site call goes through publicApiUrl, and Netlify Forms stays the default', () => {
	const files = readdirSync(join(root, 'src'), { recursive: true }).filter((file) => /\.(ts|astro)$/.test(file) && !file.startsWith(join('lib', 'admissions')));
	for (const file of files) assert.doesNotMatch(read(join('src', file)), /(?:fetch\(|: |= )'\/api\//, file);
	for (const file of ['src/pages/contact.astro', 'src/components/NewsletterSignup.astro']) {
		const source = read(file);
		assert.match(source, /data-form-endpoint=\{publicFormEndpoint\(\)\}/);
		assert.match(source, /fetch\('\/', \{/);
		assert.match(source, /data-netlify="true"/);
	}
});

test('CORS: exact allowlist, local origins only in dev', async () => {
	const { frameAncestors, originAllowed, preflight, withCors } = await import('../portal/src/lib/public-cors.ts');
	const env = { PUBLIC_SITE_URL: 'https://site.example.com/', PORTAL_ORIGIN: 'https://portal.example.com', PUBLIC_API_ALLOWED_ORIGINS: ' https://a.up.railway.app , nonsense, *' };
	for (const origin of ['https://trinityclassical.academy', 'https://www.trinityclassical.academy', 'https://site.example.com', 'https://portal.example.com', 'https://a.up.railway.app']) assert.equal(originAllowed(origin, env, false), true, origin);
	for (const origin of ['', 'null', '*', 'http://trinityclassical.academy', 'https://trinityclassical.academy.evil.com', 'https://b.up.railway.app', 'http://localhost:4321', 'nonsense']) assert.equal(originAllowed(origin, env, false), false, origin);
	assert.equal(originAllowed('http://localhost:4321', env, true), true);
	assert.equal(originAllowed('http://127.0.0.1:9', env, true), true);
	assert.equal(originAllowed('http://localhost.evil.com', env, true), false);

	const from = (origin) => new Request('https://portal.example.com/api/public/forms', { method: 'OPTIONS', headers: { origin } });
	const allowed = preflight(from('https://trinityclassical.academy'), env, false);
	assert.equal(allowed.status, 204);
	assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://trinityclassical.academy');
	assert.equal(allowed.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
	assert.equal(allowed.headers.get('access-control-allow-headers'), 'Content-Type, Accept');
	assert.equal(allowed.headers.get('vary'), 'Origin');
	assert.equal(allowed.headers.get('access-control-allow-credentials'), null);
	const refused = withCors(from('https://evil.example'), Response.json({}), env, false);
	assert.equal(refused.headers.get('access-control-allow-origin'), null);
	assert.equal(refused.headers.get('vary'), 'Origin');
	assert.match(frameAncestors(env, false), /^frame-ancestors 'self' https:\/\/trinityclassical\.academy /);
	assert.doesNotMatch(frameAncestors(env, false), /localhost/);
});

test('/api/public routing: preflight, blocked origins, unknown paths, honeypots and admissions', async () => {
	const { GET, OPTIONS, POST } = await import(pathToFileURL(join(root, 'portal/src/pages/api/public/[...path].ts')).href);
	const site = 'https://trinityclassical.academy';
	const call = (handler, path, init = {}) => handler({ request: new Request(`https://portal.trinityclassical.academy/api/public/${path}`, { ...init, headers: { origin: site, ...init.headers } }) });
	const json = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

	assert.equal((await call(OPTIONS, 'forms', { method: 'OPTIONS' })).status, 204);
	for (const path of ['nope', 'admin', 'curriculum', 'banner/flyer/x', '../badges']) {
		const response = await call(GET, path);
		assert.equal(response.status, 404, path);
		assert.equal(response.headers.get('access-control-allow-origin'), site);
		assert.deepEqual(await response.json(), { error: 'Not found.' });
	}
	assert.equal((await call(GET, 'forms')).status, 404);
	const evil = await call(POST, 'forms', json({ formName: 'contact', email: 'a@example.com' }, { origin: 'https://evil.example' }));
	assert.equal(evil.status, 403);
	assert.equal(evil.headers.get('access-control-allow-origin'), null);
	// Reaches the shared admissions handler with its path and body intact (these answers need no database).
	const invalid = await call(POST, 'interest', json({ name: '', email: 'nope' }));
	assert.equal(invalid.status, 400);
	assert.equal(invalid.headers.get('access-control-allow-origin'), site);
	assert.ok((await invalid.json()).fields.email);
	assert.equal((await call(POST, 'updates/', json({ email: 'nope' }))).status, 400);
	assert.equal((await call(POST, 'tour-requests', json({ company: 'bot' }))).status, 200);
});

test('website forms: validation, honeypot, rate limit and what is saved', async (t) => {
	t.mock.method(console, 'log', () => {});
	t.mock.method(console, 'error', () => {});
	const { handlePublicForm } = await import('../portal/src/lib/public-forms.ts');
	const saved = [];
	const attempts = [];
	const deps = { env: { INCOMING_PRODUCTION: 'yes' }, upsert: async (row) => { saved.push(row); return { id: '1', inserted: true }; }, limited: async () => false, record: async (...args) => { attempts.push(args); } };
	const post = (body, extra = {}, type = 'application/json') => handlePublicForm(new Request('https://portal.trinityclassical.academy/api/public/forms', { method: 'POST', headers: { 'content-type': type, 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, body: typeof body === 'string' ? body : JSON.stringify(body) }), { ...deps, ...extra });

	const contact = { formName: 'contact', name: ' Pat ', email: 'Pat@Example.com', phone: '205-555-0100', interest: 'visiting', message: 'Hello', 'bot-field': '' };
	const response = await post(contact);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true });
	assert.match(saved[0].externalId, /^web-[0-9a-f-]{36}$/);
	assert.ok(Date.now() - Date.parse(saved[0].createdAt) < 60000);
	const { externalId, createdAt, ...rest } = saved[0];
	assert.deepEqual(rest, { externalSource: 'website-form', name: 'Pat', email: 'pat@example.com', phone: '205-555-0100', message: 'Hello', source: 'contact', contactType: 'visit', details: { interest: 'visiting' }, status: 'new', priorYear: false, alreadyFamily: false, contactedAt: null, contactedBy: null });
	assert.deepEqual(attempts, [['website-form', '203.0.113.7']]);

	assert.equal((await post('form-name=newsletter&name=Sam&email=sam%40example.com', {}, 'application/x-www-form-urlencoded')).status, 200);
	assert.equal(saved[1].contactType, 'newsletter');
	assert.notEqual(saved[1].externalId, externalId);

	const count = saved.length;
	assert.deepEqual(await (await post({ ...contact, 'bot-field': 'x' })).json(), { ok: true });
	for (const bad of [{ ...contact, email: 'nope' }, { ...contact, email: '' }, { ...contact, formName: 'other' }, { email: 'a@example.com' }, '[]', '{']) assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
	assert.equal((await post(contact, {}, 'text/plain')).status, 400);
	assert.equal((await post(contact, { limited: async () => true })).status, 429);
	const preview = await post(contact, { env: {} });
	assert.equal(preview.status, 200);
	assert.equal((await preview.json()).skipped, 'not-production');
	assert.equal(saved.length, count, 'none of those were saved');
	assert.equal((await post(contact, { upsert: async () => { throw new Error('down'); } })).status, 500, 'a failed save is never reported as sent');
	for (const file of ['portal/src/components/pages/families/FamilySheet.astro', 'portal/src/pages/admin/families/[id].astro']) {
		assert.match(read(file), /\['netlify-forms', 'website-form'\]\.includes\(\w+\.externalSource\) \? \(\w+\.source === 'newsletter' \? 'Website newsletter form' : 'Website contact form'\)/, file);
	}
});

test('the caller address: X-Real-IP counts only on Railway', async (t) => {
	const { clientKey } = await import('../portal/src/lib/security.ts');
	const request = new Request('https://x.example', { headers: { 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '203.0.113.7' } });
	withEnv(t, { RAILWAY_ENVIRONMENT: undefined });
	assert.equal(clientKey(request), '203.0.113.7');
	process.env.RAILWAY_ENVIRONMENT = 'production';
	assert.equal(clientKey(request), '198.51.100.1');
});

test('cron scripts: importable, scheduled like the Netlify functions, and matched by their Railway config', async () => {
	const config = (name) => JSON.parse(read(`railway/${name}.json`));
	for (const [script, name, netlify] of [
		['board-daily-summary', 'cron-board-summary', 'board-daily-summary'],
		['classreach-sync', 'cron-classreach', 'classreach-sync'],
		['formaloo-catchup', 'cron-formaloo', 'formaloo-catchup'],
		['incoming-digest', 'cron-incoming-digest', 'incoming-digest'],
		['pg-backup', 'cron-pg-backup', null],
	]) {
		assert.equal(typeof (await import(`../scripts/cron/${script}.mjs`)).run, 'function', script);
		const { deploy } = config(name);
		assert.equal(deploy.startCommand, `node --experimental-strip-types scripts/cron/${script}.mjs`);
		assert.equal(deploy.restartPolicyType, 'NEVER');
		assert.equal(deploy.cronSchedule, netlify ? /schedule: '([^']+)'/.exec(read(`portal/netlify/functions/${netlify}.ts`))[1] : '0 8 * * *');
	}
	assert.equal(config('portal').deploy.healthcheckPath, '/health');
	for (const file of readdirSync(join(root, 'railway')).filter((name) => name.endsWith('.json'))) assert.equal(JSON.parse(read(`railway/${file}`)).$schema, 'https://railway.com/railway.schema.json', file);
	assert.ok(existsSync(join(root, config('cron-pg-backup').build.dockerfilePath)));
});

test('a late container start still counts as its scheduled minute', async () => {
	const { scheduledSlot } = await import('../scripts/cron/lib.mjs');
	const { digestDue, formalooCatchupDue } = await import('../packages/school/src/incoming/digest.ts');
	const at = (iso, minute) => scheduledSlot(minute, new Date(iso));
	assert.equal(at('2027-01-15T13:03:20Z', 0).toISOString(), '2027-01-15T13:00:00.000Z');
	assert.equal(at('2027-01-15T12:10:00Z', 30).toISOString(), '2027-01-15T11:30:00.000Z');
	assert.equal(at('2027-01-15T00:10:00Z', 30).toISOString(), '2027-01-14T23:30:00.000Z');
	assert.equal(digestDue(new Date('2027-01-15T13:03:20Z')), false, 'the exact-minute check alone would skip');
	assert.equal(digestDue(at('2027-01-15T13:03:20Z', 0)), true);
	assert.equal(digestDue(at('2027-01-15T12:03:20Z', 0)), false);
	assert.equal(formalooCatchupDue(at('2027-07-15T11:32:00Z', 30)), true);
	assert.equal(formalooCatchupDue(at('2027-07-15T12:32:00Z', 30)), false);
});

test('cron scripts exit: 0 when there is nothing to do, 1 when they fail, without printing credentials', () => {
	const run = (script, env) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', `scripts/cron/${script}.mjs`], { cwd: root, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 30000 });
	for (const script of ['classreach-sync', 'formaloo-catchup', 'incoming-digest']) {
		const result = run(script, {});
		assert.equal(result.status, 0, result.stderr);
		assert.ok(JSON.parse(result.stdout.trim().split('\n').at(-1)).skipped, script);
	}
	const bucket = { BUCKET: 'b', ENDPOINT: 'http://127.0.0.1:1', ACCESS_KEY_ID: 'a', SECRET_ACCESS_KEY: 's3-secret' };
	const url = 'postgres://u:never-print@127.0.0.1:1/tca';
	for (const [env, message] of [[bucket, /DATABASE_URL is not set/], [{ DATABASE_URL: url }, /bucket is not configured/], [{ ...bucket, DATABASE_URL: url }, /pg_dump/], [{ ...bucket, DATABASE_URL: url, BACKUP_RETENTION_DAYS: '3O' }, /BACKUP_RETENTION_DAYS/]]) {
		const result = run('pg-backup', env);
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
		assert.doesNotMatch(result.stdout + result.stderr, /never-print|s3-secret/);
	}
	assert.equal(run('board-daily-summary', { DATABASE_URL: url }).status, 1);
});

test('backup names, retention and connection settings', async () => {
	const { backupKey, pgEnv, retentionDays } = await import('../scripts/cron/pg-backup.mjs');
	assert.equal(backupKey(new Date('2027-01-02T08:00:05.123Z')), 'backups/pg/tca-20270102-080005.dump');
	assert.equal(retentionDays(''), 30);
	assert.equal(retentionDays('7'), 7);
	assert.equal(retentionDays('0'), 0);
	assert.throws(() => retentionDays('-1'));
	assert.deepEqual(pgEnv('postgres://user:p%40ss@db.example.com:6543/tca?sslmode=verify-full'), { PGHOST: 'db.example.com', PGPORT: '6543', PGUSER: 'user', PGPASSWORD: 'p@ss', PGDATABASE: 'tca', PGSSLMODE: 'verify-full' });
	assert.equal(pgEnv('postgres://u:p@postgres.railway.internal/railway').PGSSLMODE, 'disable');
});

test('portal build picks its adapter: Netlify unless asked for Node or on Railway', () => {
	const adapter = (env) => {
		const result = spawnSync(process.execPath, ['--input-type=module', '-e', `const { default: c } = await import(${JSON.stringify(pathToFileURL(join(root, 'portal/astro.config.mjs')).href)}); console.log(JSON.stringify([c.adapter.name, (c.security?.allowedDomains ?? []).map((d) => d.hostname)]))`], { cwd: join(root, 'portal'), env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, encoding: 'utf8', timeout: 30000 });
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout.trim().split('\n').at(-1));
	};
	assert.deepEqual(adapter({ PORTAL_ADAPTER: 'node', RAILWAY_PUBLIC_DOMAIN: 'p.up.railway.app' }), ['@astrojs/node', ['portal.trinityclassical.academy', 'p.up.railway.app', 'localhost', '127.0.0.1']]);
	assert.equal(adapter({ RAILWAY_PROJECT_ID: 'p' })[0], '@astrojs/node');
	assert.deepEqual(adapter({}), ['@astrojs/netlify', []]);
	assert.equal(adapter({ NETLIFY: 'true', RAILWAY_PROJECT_ID: 'p' })[0], '@astrojs/netlify');
	assert.equal(adapter({ NETLIFY: 'true' })[0], '@astrojs/netlify');
	assert.equal(adapter({ PORTAL_ADAPTER: 'netlify' })[0], '@astrojs/netlify');
	assert.equal(adapter({ NETLIFY: 'true', PORTAL_ADAPTER: 'node' })[0], '@astrojs/node');
});

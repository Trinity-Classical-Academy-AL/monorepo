import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { parse } from 'smol-toml';

// The website's server on Railway (railway/website/serve.mjs). What it should answer was read off the live
// Netlify site. It runs here on a small stand-in for dist with the real _redirects and _headers.

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, 'railway/website/serve.mjs');
const netlify = parse(readFileSync(join(root, 'netlify.toml'), 'utf8'));
const REVALIDATE = 'public, max-age=0, must-revalidate';
const IMMUTABLE = 'public, max-age=31536000, immutable';
// Netlify adds HSTS to every response by itself, so it is not in netlify.toml.
const HSTS = 'max-age=31536000';
const SECURITY = Object.fromEntries(Object.entries(netlify.headers.find((rule) => rule.for === '/*').values).map(([name, value]) => [name.toLowerCase(), value]));
const VIDEO = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 256));
const PAGE = (name) => `<!doctype html><title>${name}</title>${'<p>Trinity Classical Academy</p>'.repeat(100)}`;

function fixture(files) {
	const outer = mkdtempSync(join(tmpdir(), 'tca-site-'));
	const dist = join(outer, 'dist');
	for (const [name, body] of Object.entries(files)) {
		mkdirSync(dirname(join(dist, name)), { recursive: true });
		writeFileSync(join(dist, name), body);
	}
	writeFileSync(join(outer, 'secret.txt'), 'outside dist');
	for (const name of ['_redirects', '_headers']) if (!(name in files)) copyFileSync(join(root, 'railway/website', name), join(dist, name));
	return { outer, dist };
}

let outer, server, port;
/** One request with the path sent exactly as written (fetch would tidy it). */
const get = (path, { method = 'GET', headers = {}, on = port } = {}) => new Promise((resolve, reject) => {
	const req = request({ host: '127.0.0.1', port: on, path, method, headers }, (res) => {
		const chunks = [];
		res.on('data', (chunk) => chunks.push(chunk));
		res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, location: res.headers.location, body: Buffer.concat(chunks) }));
	});
	req.on('error', reject);
	req.end();
});
const hasSecurity = (res, label) => { for (const [name, value] of Object.entries(SECURITY)) assert.equal(res.headers[name], value, `${label} ${name}`); };

before(async () => {
	const { createWebsiteServer } = await import('../railway/website/serve.mjs');
	const site = fixture({
		'index.html': PAGE('home'),
		'404.html': PAGE('not found'),
		'contact/index.html': PAGE('contact'),
		'our-philosophy/index.html': PAGE('philosophy'),
		'resources/tuition/index.html': PAGE('tuition'),
		'tour/index.html': PAGE('meta refresh'),
		'_astro/app.abc.js': 'console.log(1);'.repeat(200),
		'videos/hero.mp4': VIDEO,
		'robots.txt': 'User-agent: *',
		'sitemap-index.xml': '<sitemapindex/>',
		'Calendar 2026.pdf': '%PDF',
	});
	outer = site.outer;
	server = createWebsiteServer(site.dist).listen(0, '127.0.0.1');
	await once(server, 'listening');
	port = server.address().port;
});
after(() => { server?.close(); if (outer) rmSync(outer, { recursive: true, force: true }); });

test('every netlify.toml redirect keeps its status, target and query string', async () => {
	assert.equal(netlify.redirects.length, 25);
	for (const { from, to, status } of netlify.redirects) {
		const plain = await get(from);
		assert.deepEqual([plain.status, plain.location], [status, to], from);
		assert.equal(plain.headers['cache-control'], REVALIDATE, from);
		hasSecurity(plain, from);
		const query = await get(`${from}?x=a%20b&y=%26`);
		assert.deepEqual([query.status, query.location], [status, `${to}?x=a%20b&y=%26`], `${from} with a query`);
	}
	assert.equal((await get('/tour', { method: 'HEAD' })).location, '/visit/');
	assert.equal((await get('/tour//')).location, '/visit/');
	assert.equal((await get('/tuition-%2526-fee-policy')).status, 404);
});

test('a redirect without force yields to a page, and /our-philosophy/ does not loop', async (t) => {
	const res = await get('/our-philosophy/');
	assert.equal(res.status, 200);
	assert.match(res.body.toString(), /philosophy/);

	const { createWebsiteServer } = await import('../railway/website/serve.mjs');
	const site = fixture({ '404.html': 'x', 'a/index.html': 'page a', 'b/index.html': 'page b', _redirects: '/a/ /z/ 301\n/b/ /z/ 301!\n/b/ /late/ 302!\n' });
	const other = createWebsiteServer(site.dist).listen(0, '127.0.0.1');
	t.after(() => { other.close(); rmSync(site.outer, { recursive: true, force: true }); });
	await once(other, 'listening');
	const on = other.address().port;
	assert.equal((await get('/a/', { on })).body.toString(), 'page a');
	const forced = await get('/b/', { on });
	assert.deepEqual([forced.status, forced.location], [301, '/z/'], 'forced, and the first rule wins');
});

test('other spellings of a page redirect to its one address', async () => {
	for (const [path, location] of [
		['/contact', '/contact/'], ['/contact?x=1', '/contact/?x=1'], ['/resources/tuition', '/resources/tuition/'],
		['/contact.html', '/contact/'], ['/contact/index', '/contact/'], ['/index', '/'], ['/404/', '/404'],
		['/Contact', '/contact/'], ['/CONTACT/', '/contact/'], ['//contact', '/contact/'], ['/contact//', '/contact/'], ['/con%74act', '/contact/'],
	]) {
		const res = await get(path);
		assert.deepEqual([res.status, res.location], [301, location], path);
	}
});

test('unknown paths get the 404 page with status 404', async () => {
	for (const path of ['/nope-xyz', '/nope-xyz/', '/nope.html', '/_astro', '/resources', '/contact/./', '/Calendar', '/_redirects', '/_headers', '/%5Fredirects']) {
		const res = await get(path);
		assert.equal(res.status, 404, path);
		assert.match(res.body.toString(), /not found/, path);
		assert.match(res.headers['content-type'], /^text\/html/, path);
		hasSecurity(res, path);
	}
	assert.equal((await get('/nope-xyz')).headers['cache-control'], REVALIDATE);
	assert.equal((await get('/nope-xyz', { headers: { 'if-none-match': (await get('/404.html')).headers.etag } })).status, 404, 'never a 304');
	assert.equal((await get('/404')).status, 200);
});

test('files carry their type, cache and security headers', async () => {
	for (const [path, type, cache] of [
		['/', 'text/html; charset=utf-8', REVALIDATE], ['/contact/', 'text/html; charset=utf-8', REVALIDATE], ['/contact/index.html', 'text/html; charset=utf-8', REVALIDATE],
		['/_astro/app.abc.js', 'text/javascript; charset=utf-8', IMMUTABLE], ['/videos/hero.mp4', 'video/mp4', IMMUTABLE],
		['/robots.txt', 'text/plain; charset=utf-8', 'public, max-age=3600'], ['/sitemap-index.xml', 'application/xml', 'public, max-age=3600'],
		['/Calendar%202026.pdf', 'application/pdf', REVALIDATE],
	]) {
		const res = await get(path);
		assert.deepEqual([res.status, res.headers['content-type'], res.headers['cache-control']], [200, type, cache], path);
		hasSecurity(res, path);
	}
});

test('www goes to the bare domain in one hop, keeping the path and query exactly', async () => {
	const www = { host: 'www.trinityclassical.academy' };
	for (const path of ['/', '/tour?x=1&y=2', '/visit/?a=b%20c', '/nope-xyz', '/health', '/robots.txt', '/contact', '/%zz', '//evil.example/x', '/?to=https://evil.example']) {
		const res = await get(path, { headers: www });
		assert.deepEqual([res.status, res.location], [301, `https://trinityclassical.academy${path}`], path);
		assert.equal(res.headers['strict-transport-security'], HSTS, path);
	}
	for (const host of ['WWW.TrinityClassical.Academy', 'www.trinityclassical.academy:443']) {
		assert.equal((await get('/visit/', { headers: { host } })).location, 'https://trinityclassical.academy/visit/', host);
	}
	// A full URL as the request target must not be glued onto the domain name.
	const absolute = await get('http://evil.example/x', { headers: www });
	assert.deepEqual([absolute.status, absolute.location], [400, undefined]);
});

test('every other host is served normally', async () => {
	for (const host of [
		'trinityclassical.academy', 'website-production-a96ca7dc.up.railway.app', 'website-staging.up.railway.app', 'healthcheck.railway.app', 'localhost:8080',
		'www.trinityclassical.academy.evil.example', 'evil-www.trinityclassical.academy', 'wwwxtrinityclassical.academy', 'www.evil.example',
	]) {
		const headers = { host };
		assert.equal((await get('/', { headers })).status, 200, host);
		assert.deepEqual([(await get('/health', { headers })).status, (await get('/nope-xyz', { headers })).status], [200, 404], host);
		assert.equal((await get('/tour', { headers })).location, '/visit/', host);
	}
});

test('every response carries HSTS exactly as Netlify sends it', async () => {
	for (const [path, status] of [
		['/', 200], ['/contact/', 200], ['/_astro/app.abc.js', 200], ['/videos/hero.mp4', 200], ['/robots.txt', 200], ['/health', 200],
		['/tour', 301], ['/contact', 301], ['/nope-xyz', 404], ['/%zz', 400],
	]) {
		const res = await get(path);
		assert.deepEqual([res.status, res.headers['strict-transport-security']], [status, HSTS], path);
	}
});

test('path traversal and malformed paths are refused', async () => {
	for (const path of ['/../secret.txt', '/contact/../../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/%zz', '/%00']) {
		const res = await get(path);
		assert.ok([400, 404].includes(res.status), `${path} ${res.status}`);
		assert.doesNotMatch(res.body.toString(), /outside dist/, path);
	}
	assert.equal((await get('/%zz')).status, 400);
	assert.equal((await get('/')).status, 200, 'still serving');
});

test('HEAD, conditional, compressed and partial requests', async () => {
	const page = await get('/');
	const head = await get('/', { method: 'HEAD' });
	assert.deepEqual([head.status, head.headers['content-length'], head.body.length], [200, String(page.body.length), 0]);
	assert.equal((await get('/', { headers: { 'if-none-match': page.headers.etag } })).status, 304);
	assert.equal((await get('/', { headers: { 'if-none-match': '"other"' } })).status, 200);

	for (const [accept, encoding, decode] of [['gzip, br', 'br', brotliDecompressSync], ['gzip', 'gzip', gunzipSync]]) {
		const res = await get('/', { headers: { 'accept-encoding': accept } });
		assert.deepEqual([res.headers['content-encoding'], res.headers.vary], [encoding, 'Accept-Encoding']);
		assert.ok(res.body.length < page.body.length);
		assert.deepEqual(decode(res.body), page.body);
		assert.equal((await get('/', { headers: { 'accept-encoding': accept, 'if-none-match': res.headers.etag } })).status, 304);
	}
	assert.equal((await get('/', { headers: { 'accept-encoding': 'br;q=0' } })).headers['content-encoding'], undefined);
	assert.equal((await get('/videos/hero.mp4', { headers: { 'accept-encoding': 'br' } })).headers['content-encoding'], undefined);

	for (const [range, expected, contentRange] of [['bytes=0-9', VIDEO.subarray(0, 10), 'bytes 0-9/1000'], ['bytes=990-', VIDEO.subarray(990), 'bytes 990-999/1000'], ['bytes=-5', VIDEO.subarray(995), 'bytes 995-999/1000'], ['bytes=990-5000', VIDEO.subarray(990), 'bytes 990-999/1000']]) {
		const res = await get('/videos/hero.mp4', { headers: { range } });
		assert.deepEqual([res.status, res.headers['content-range']], [206, contentRange], range);
		assert.deepEqual(res.body, expected, range);
	}
	assert.equal((await get('/videos/hero.mp4', { headers: { range: 'bytes=1000-' } })).status, 416);
	assert.equal((await get('/videos/hero.mp4', { headers: { range: 'bytes=0-9', 'if-range': '"old"' } })).status, 200);

	const post = await get('/contact/', { method: 'POST' });
	assert.deepEqual([post.status, post.headers.allow], [405, 'GET, HEAD']);
});

test('rules it cannot apply stop the server from starting', async (t) => {
	const { createWebsiteServer } = await import('../railway/website/serve.mjs');
	for (const rule of ['/old/* /new/:splat 301', '/api/x https://example.com/x 200', '/a /b', '/a /b 301 Country=us']) {
		const site = fixture({ '404.html': 'x', _redirects: rule });
		t.after(() => rmSync(site.outer, { recursive: true, force: true }));
		assert.throws(() => createWebsiteServer(site.dist), /_redirects/, rule);
	}
});

test('Railway starts it: start command, PORT, /health and a clean stop', async (t) => {
	const { build, deploy } = JSON.parse(readFileSync(join(root, 'railway/website.json'), 'utf8'));
	assert.equal(build.buildCommand, 'npm run build');
	assert.equal(deploy.startCommand, 'node railway/website/serve.mjs');
	assert.equal(deploy.healthcheckPath, '/health');
	// Railpack serves an Astro site with Caddy unless it sees a start command here or on the service.
	assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.start, deploy.startCommand);

	const site = fixture({ '404.html': 'x', 'index.html': 'home' });
	t.after(() => rmSync(site.outer, { recursive: true, force: true }));
	const child = spawn(process.execPath, [script, site.dist], { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
	t.after(() => child.kill('SIGKILL'));
	const [line] = await once(child.stdout, 'data');
	const on = Number(/port (\d+)/.exec(line.toString())[1]);
	const health = await get('/health', { on });
	assert.deepEqual([health.status, health.body.toString()], [200, 'ok']);
	child.kill('SIGTERM');
	assert.deepEqual(await once(child, 'exit'), [0, null]);
});

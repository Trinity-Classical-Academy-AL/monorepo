// The website's web server on Railway. Serves the built site (dist) the way Netlify does: redirects from
// dist/_redirects, headers from dist/_headers, one address per page, and 404.html with a real 404.
// Netlify does not use this file. Start: node railway/website/serve.mjs [dist folder]   (docs/railway-migration.md)
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, gzip } from 'node:zlib';

const DEFAULT_CACHE = 'public, max-age=0, must-revalidate';
// Netlify does these two by itself, so they are not in netlify.toml, _redirects or _headers.
const HSTS = 'max-age=31536000';
const WWW_HOST = /^www\.trinityclassical\.academy(:\d+)?$/i;
const SITE = 'https://trinityclassical.academy';
const TYPES = {
	'.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/vnd.microsoft.icon',
	'.woff': 'font/woff', '.woff2': 'font/woff2', '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf',
};
const COMPRESSIBLE = /^text\/|^application\/(xml|json|manifest)|^image\/(svg|vnd)/;
const COMPRESS = { br: promisify(brotliCompress), gzip: promisify(gzip) };

/** Lines of a Netlify rules file without blanks and comments. */
const ruleLines = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('#'));

/** Plain "from to status" rules only. Anything else stops the server, rather than being ignored. */
function readRedirects(file) {
	return ruleLines(file).map((line) => {
		const [from, to, code, ...rest] = line.trim().split(/\s+/);
		const [, status, force] = /^(30[12378])(!?)$/.exec(code ?? '') ?? [];
		if (!status || rest.length || /[*:]/.test(from)) throw new Error(`Unsupported rule in _redirects: ${line}`);
		return { from: decodeURIComponent(from), to, status: Number(status), force: Boolean(force) };
	});
}

function readHeaders(file) {
	const rules = [];
	for (const line of ruleLines(file)) {
		if (/^\s/.test(line)) {
			const at = line.indexOf(':');
			rules.at(-1).values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
		} else {
			const pattern = line.trim().split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
			rules.push({ pattern: new RegExp(`^${pattern}$`), values: {} });
		}
	}
	return rules;
}

/**
 * Every file in dist by URL path, and every spelling of a page with the page's one address.
 * Requests are only ever looked up here, so a path cannot reach a file outside dist.
 */
function readSite(dist) {
	const files = new Map();
	const pages = new Map();
	for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		const url = path.slice(dist.length).split(sep).join('/');
		if (url === '/_redirects' || url === '/_headers') continue;
		const bytes = readFileSync(path);
		const type = TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
		const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
		files.set(url, { path, type, size: bytes.length, hash, compressed: {} });
	}
	for (const [url, file] of files) {
		if (!url.endsWith('.html')) continue;
		const isIndex = url.endsWith('/index.html');
		const base = url.slice(0, isIndex ? -'/index.html'.length : -'.html'.length);
		const address = isIndex ? `${base}/` : base;
		for (const name of [base, `${base}/`, `${base}.html`, ...(isIndex ? [`${base}/index`] : [])]) {
			if (isIndex || !pages.has(name.toLowerCase())) pages.set(name.toLowerCase(), { address, file });
		}
	}
	return { files, pages };
}

/** The best encoding the browser accepts, or undefined. */
function encodingFor(header = '') {
	const accepted = header.split(',').map((part) => part.trim().toLowerCase().split(/\s*;\s*/)).filter(([, q]) => !/^q=0(\.0*)?$/.test(q ?? '')).map(([name]) => name);
	return ['br', 'gzip'].find((name) => accepted.includes(name));
}

/** The requested byte range: undefined for the whole file, null when it lies outside it. */
function rangeOf(header, size) {
	const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? [];
	if (!first && !last) return undefined;
	const start = first ? Number(first) : Math.max(0, size - Number(last));
	const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
	if (first && last && Number(last) < start) return undefined;
	return start < size ? { start, end } : null;
}

async function sendFile(req, res, file, status = 200) {
	res.setHeader('Content-Type', file.type);
	let etag = `"${file.hash}"`;
	let body;
	if (COMPRESSIBLE.test(file.type)) {
		res.setHeader('Vary', 'Accept-Encoding');
		const encoding = encodingFor(req.headers['accept-encoding']);
		if (encoding) {
			// Compressed once, on first use, then kept.
			body = await (file.compressed[encoding] ??= COMPRESS[encoding](readFileSync(file.path)));
			res.setHeader('Content-Encoding', encoding);
			etag = `W/${etag}`;
		}
	}
	let range;
	if (status === 200) {
		res.setHeader('ETag', etag);
		const known = (req.headers['if-none-match'] ?? '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
		if (known.includes('*') || known.includes(`"${file.hash}"`)) return res.writeHead(304).end();
		if (!body) {
			res.setHeader('Accept-Ranges', 'bytes');
			const ifRange = req.headers['if-range'];
			if (!ifRange || ifRange === etag) range = rangeOf(req.headers.range, file.size);
			if (range === null) return res.writeHead(416, { 'Content-Range': `bytes */${file.size}` }).end();
		}
	}
	if (range) {
		status = 206;
		res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${file.size}`);
	}
	res.writeHead(status, { 'Content-Length': body ? body.length : range ? range.end - range.start + 1 : file.size });
	if (req.method === 'HEAD') return res.end();
	if (body) return res.end(body);
	// The visitor may leave halfway through a video. pipeline closes the file then.
	pipeline(createReadStream(file.path, range), res, () => {});
}

/** @param {string} dir the built site */
export function createWebsiteServer(dir) {
	const dist = resolve(dir);
	const redirects = readRedirects(join(dist, '_redirects'));
	const headers = readHeaders(join(dist, '_headers'));
	const { files, pages } = readSite(dist);
	const notFound = files.get('/404.html');
	if (!notFound) throw new Error(`No 404.html in ${dist}`);

	async function answer(req, res) {
		res.setHeader('Strict-Transport-Security', HSTS);
		const text = (status, body, extra = {}) => res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }).end(body);
		// Only a target starting with "/" can be added to SITE without changing the domain.
		if (WWW_HOST.test(req.headers.host ?? '') && req.url.startsWith('/')) return text(301, `Redirecting to ${SITE}${req.url}`, { Location: SITE + req.url });

		const [, rawPath, query] = /^([^?]*)(.*)$/s.exec(req.url);
		let asked;
		try { asked = decodeURIComponent(rawPath); } catch { /* malformed */ }
		const path = asked?.replace(/\/{2,}/g, '/');
		const values = headers.find((rule) => rule.pattern.test(path ?? '/'))?.values ?? {};
		for (const [name, value] of Object.entries({ 'Cache-Control': DEFAULT_CACHE, ...values })) res.setHeader(name, value);

		if (!path?.startsWith('/') || path.split(/[/\\]/).includes('..')) return text(400, 'Bad request');
		if (path === '/health') return text(200, 'ok');

		const page = pages.get(path.toLowerCase());
		const file = files.get(path) ?? (page?.address === asked ? page.file : undefined);
		const rule = redirects.find((item) => item.from === path && (item.force || !(file || page)));
		const redirect = rule ?? (!file && page ? { status: 301, to: encodeURI(page.address) } : undefined);
		if (redirect) return text(redirect.status, `Redirecting to ${redirect.to}`, { Location: redirect.to + query });

		if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'Method not allowed', { Allow: 'GET, HEAD' });
		return file ? sendFile(req, res, file) : sendFile(req, res, notFound, 404);
	}

	return createServer((req, res) => {
		answer(req, res).catch((error) => {
			console.error(`${req.method} ${req.url}`, error);
			if (res.headersSent) res.destroy(); else res.writeHead(500).end();
		});
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const server = createWebsiteServer(process.argv[2] ?? fileURLToPath(new URL('../../dist', import.meta.url)));
	server.listen(Number(process.env.PORT ?? 8080), () => console.log(`Website on port ${server.address().port}`));
	// Railway stops the old container with SIGTERM: finish open requests, then exit.
	process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

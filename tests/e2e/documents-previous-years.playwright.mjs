// Documents, Phase 3 (handbook polish): "Previous years" on the reader lists the last published version per
// label, newest first, never the draft; each opens a read-only copy at /documents/<slug>/v/<number> with a
// banner back to the current one. Past versions are read by exactly who may read the document today:
// Public signed out, Families and staff after sign-in (never a prospect). No comments, no staff links, no
// drafts. /handbook on the portal goes to the Student Handbook with a 302.
// DOCS_SHOTS=<dir> also saves screenshots for review.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { db } from '@tca/school';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const shots = process.env.DOCS_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
const errors = [];

async function open(who, width = 1440) {
	const context = await browser.newContext({ viewport: { width, height: 900 } });
	if (who) await context.addCookies([{ name: 'tca_family_session', value: seed.cookies[who], url: base }]);
	const page = await context.newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', (error) => errors.push(`${who ?? 'signed out'}: ${error.message}`));
	return { context, page };
}
const hydrated = (page) => page.waitForFunction(() => [...document.querySelectorAll('astro-island')].every((island) => !island.hasAttribute('ssr')
	&& (!island.firstElementChild || Object.keys(island.firstElementChild).some((key) => key.startsWith('__reactFiber')))));
async function visit(page, path) { const response = await page.goto(base + path, { waitUntil: 'networkidle' }); await hydrated(page); return response; }
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const COMMENT_UI = '.sd-rail, .sd-rail-open, [data-sd-composer], [data-sd-float], [data-sd-rail-open], [data-sd-thread], [data-sd-root], form input[name="action"][value="comment"], form input[name="action"][value="thread-status"]';
const years = (page) => page.locator('[data-doc-previous] li a').evaluateAll((nodes) => nodes.map((node) => [node.textContent.trim(), node.getAttribute('href')]));
const signInFor = (path) => `/?next=${encodeURIComponent(path)}`;

try {
	const handbook = `/documents/${seed.yearsHandbook}`;
	const policy = `/documents/${seed.yearsPolicy}`;
	const policyTitle = (await db()`select title from documents where slug = ${seed.yearsPolicy}`)[0].title;

	// 1. Signed out, the Public handbook: the current year, and "Previous years" newest first without the draft.
	{
		const { context, page } = await open(null);
		const response = await visit(page, handbook);
		assert.equal(response.status(), 200);
		assert.match(await page.locator('.sd-body').first().innerText(), /the 2026–27 School Year text/, 'the canonical reader is the current published version');
		const toggle = page.locator('[data-doc-previous] summary');
		assert.equal(await toggle.innerText(), 'Previous years');
		assert.ok(await toggle.isVisible());
		assert.equal(await page.locator('[data-doc-previous] li').first().isVisible(), false, 'quiet until opened');
		await toggle.click();
		assert.deepEqual(await years(page), [['2025–26 School Year', `${handbook}/v/2`], ['2024–25 School Year', `${handbook}/v/1`]]);
		const html = await page.content();
		assert.ok(!html.includes('2027–28') && !html.includes(seed.yearsNote) && !html.includes('draft text'), 'the draft never shows');
		await shot(page, 'previous-years-open');

		// 2. A past year: banner, canonical link, that year's text; no draft, comments, staff links or list.
		await page.locator('[data-doc-previous] a', { hasText: '2025–26 School Year' }).click();
		await page.waitForURL(`${base}${handbook}/v/2`);
		const banner = page.locator('[data-doc-past]');
		assert.equal((await banner.innerText()).trim(), 'This is the 2025–26 handbook. See the current one.');
		assert.equal(await banner.getByRole('link', { name: 'See the current one.' }).getAttribute('href'), handbook);
		assert.match(await page.locator('.sd-body').first().innerText(), /the 2025–26 School Year text/);
		assert.doesNotMatch(await page.locator('main').innerText(), /2026–27 School Year text/);
		assert.equal(await page.locator('[data-doc-previous]').count(), 0);
		assert.equal(await page.locator(COMMENT_UI).count(), 0, 'no comment UI');
		assert.equal(await page.getByRole('link', { name: 'Review' }).count(), 0, 'no staff links');
		assert.equal(await page.locator('.side, [data-portal-sidebar], .mnav, [data-portal-area]').count(), 0, 'the plain public page');
		assert.ok(!(await page.content()).includes(seed.yearsNote));
		assert.equal(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), signInFor(`${handbook}/v/2`));
		await shot(page, 'previous-year-signed-out');
		await banner.getByRole('link', { name: 'See the current one.' }).click();
		await page.waitForURL(`${base}${handbook}`);
		assert.match(await page.locator('.sd-body').first().innerText(), /the 2026–27 School Year text/);

		// The draft (v4) and the current version (v3) never open as past versions; nor does a made-up one.
		for (const number of [4, 3, 99]) {
			const result = await context.request.get(`${base}${handbook}/v/${number}`, { maxRedirects: 0 });
			assert.equal(result.status(), 302, `v/${number}`);
			assert.equal(result.headers().location, signInFor(`${handbook}/v/${number}`));
		}
		// Families and staff: signed out, the canonical page and its past years go to sign-in, saying nothing.
		for (const path of [policy, `${policy}/v/1`]) {
			const result = await context.request.get(base + path, { maxRedirects: 0 });
			assert.equal(result.status(), 302, path);
			assert.equal(result.headers().location, signInFor(path));
		}
		// Only reading.
		const post = await context.request.post(`${base}${handbook}/v/2`, { form: { action: 'comment' }, headers: { origin: base }, maxRedirects: 0 });
		assert.notEqual(post.status(), 200);
		await context.close();
	}

	// 3. A family reads a Families and staff document's previous year inside the portal.
	{
		const { context, page } = await open('ada');
		await visit(page, policy);
		await page.locator('.shell-d [data-doc-previous] summary').click();
		assert.deepEqual(await years(page.locator('.shell-d')), [['2025–26 School Year', `${policy}/v/1`]]);
		await visit(page, `${policy}/v/1`);
		assert.equal(await page.locator('[data-portal-area]').getAttribute('data-portal-area'), 'family');
		assert.equal((await page.locator('.shell-d [data-doc-past]').innerText()).trim(), `This is the 2025–26 ${policyTitle}. See the current one.`);
		assert.match(await page.locator('.shell-d .sd-body').first().innerText(), /the 2025–26 School Year text/);
		assert.equal(await page.locator(COMMENT_UI).count(), 0);
		// A document with a single published version has no "Previous years".
		await visit(page, `/documents/${seed.studentHandbook}`);
		assert.equal(await page.locator('.shell-d [data-doc-previous]').count(), 0);
		await shot(page, 'previous-year-family');
		await context.close();
	}

	// 4. A prospect reads Public only: the handbook's past years yes, a Families and staff one's no.
	{
		const { context } = await open('pat');
		assert.equal((await context.request.get(`${base}${handbook}/v/1`)).status(), 200);
		assert.equal((await context.request.get(`${base}${policy}/v/1`)).status(), 404);
		assert.equal((await context.request.get(`${base}${policy}`)).status(), 404);
		await context.close();
	}

	// 5. Staff: Review on the current version only; past versions are reading copies.
	{
		const { context, page } = await open('office');
		await visit(page, handbook);
		assert.equal(await page.locator('.shell-d').getByRole('link', { name: 'Review' }).count(), 1);
		await page.locator('.shell-d [data-doc-previous] summary').click();
		assert.equal((await years(page.locator('.shell-d'))).length, 2);
		await visit(page, `${handbook}/v/1`);
		assert.equal(await page.locator('.shell-d').getByRole('link', { name: 'Review' }).count(), 0);
		assert.equal((await page.locator('.shell-d [data-doc-past]').innerText()).trim(), 'This is the 2024–25 handbook. See the current one.');
		assert.equal(await page.locator(COMMENT_UI).count(), 0);
		assert.ok(!(await page.content()).includes(seed.yearsNote), 'staff notes on the draft stay in review');
		await context.close();
	}

	// 6. /handbook: a 302 to the Student Handbook, which reads signed out while it is Public.
	{
		const { context, page } = await open(null);
		for (const path of ['/handbook', '/handbook/']) {
			const result = await context.request.get(base + path, { maxRedirects: 0 });
			assert.equal(result.status(), 302, path);
			assert.equal(new URL(result.headers().location, base).pathname, '/documents/student-handbook');
		}
		await visit(page, '/handbook');
		assert.equal(new URL(page.url()).pathname, '/documents/student-handbook');
		assert.match(await page.locator('.sd-body').first().innerText(), /the 2026–27 School Year text/);
		await context.close();
	}

	assert.deepEqual(errors, [], 'no page errors');
	console.log('documents previous years: ok');
} finally {
	await browser.close();
	await db().end?.();
}

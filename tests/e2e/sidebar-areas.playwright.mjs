// Sidebar areas: a tab never changes the area, and Messages (a tool for every area) never does either.
// Real clicks through the ClientRouter, at desktop (expanded and collapsed) and phone widths.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const shots = process.env.SIDEBAR_SHOTS; // a directory: also save screenshots for review
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
const errors = [];
const AREA_LABEL = { family: 'Family', staff: 'Teacher', admin: 'Admin', finance: 'Finance', developer: 'Developer' };

async function open(who, { width = 1440, collapsed = false } = {}) {
	const context = await browser.newContext({ viewport: { width, height: 900 } });
	const cookies = [{ name: 'tca_family_session', value: seed.cookies[who], url: base }];
	if (collapsed) cookies.push({ name: 'side', value: 'collapsed', url: base });
	await context.addCookies(cookies);
	const page = await context.newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
	if (process.env.DEBUG_AREAS) page.on('request', (r) => { if (r.resourceType() === 'document' || r.resourceType() === 'fetch') console.log('REQ', r.resourceType(), new URL(r.url()).pathname, r.headers().cookie?.match(/portal_area=\w+/)?.[0]); });
	await page.addInitScript(() => { window.__loads = 0; document.addEventListener('astro:page-load', () => { window.__loads += 1; }); });
	return { context, page };
}
// Navigations start after islands hydrate (see reconciled-shell.playwright.mjs).
const hydrated = (page) => page.waitForFunction(() => [...document.querySelectorAll('astro-island')].every((island) => !island.hasAttribute('ssr')
	&& (!island.firstElementChild || Object.keys(island.firstElementChild).some((key) => key.startsWith('__reactFiber')))));
async function visit(page, path) { await page.goto(base + path, { waitUntil: 'networkidle' }); await hydrated(page); }
async function click(page, locator) {
	const before = await page.evaluate(() => window.__loads);
	await locator.click();
	await page.waitForFunction((n) => window.__loads > n, before);
	await hydrated(page);
}
const areaOf = (page) => page.locator('[data-portal-area]').getAttribute('data-portal-area');
const path = (page) => new URL(page.url()).pathname;
async function expectArea(page, key, note) {
	assert.equal(await areaOf(page), key, `${note}: area`);
	if (page.viewportSize().width >= 760 && await page.locator('.side [data-area-pick]').count()) {
		assert.equal((await page.locator('.side [data-area-pick] summary strong').textContent()).trim(), AREA_LABEL[key], `${note}: switcher label`);
	}
}
async function switchArea(page, key) {
	await page.locator('.side [data-area-pick] summary').click();
	await click(page, page.locator(`.side .area-list a[data-area="${key}"]`));
	await expectArea(page, key, `switch to ${key}`);
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: false }); };

try {
	// (a) Admin + Teacher: Admin › Documents (one list) stays Admin on the list, a written document and old bookmarks; Teacher's stays Teacher.
	{
		const { context, page } = await open('headTeacher');
		await visit(page, '/admin');
		await expectArea(page, 'admin', 'admin overview');
		const sidebar = await page.evaluate(() => { window.__side = document.querySelector('[data-portal-sidebar]'); return true; });
		assert.ok(sidebar);
		await click(page, page.locator('.side .nav:not(.nav-tools) a', { hasText: 'Documents' }));
		assert.equal(path(page), '/admin/documents');
		await expectArea(page, 'admin', 'Admin › Documents');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/admin/documents');
		// The sidebar is the same element: no area change, so transition:persist kept it.
		assert.ok(await page.evaluate(() => window.__side === document.querySelector('[data-portal-sidebar]')), 'sidebar persisted within Admin');
		await shot(page, 'admin-documents-1440');
		// A written document opens its review workspace (shared with Teacher) and stays Admin, Documents still lit.
		await click(page, page.locator(`.shell-d tr[data-href="/staff/documents/${seed.handbook}"]`));
		assert.equal(path(page), `/staff/documents/${seed.handbook}`);
		await expectArea(page, 'admin', 'Admin › Documents › handbook');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/admin/documents');
		// Its back link returns to Admin's list.
		await click(page, page.locator('.shell-d .ahead a.back'));
		assert.equal(path(page), '/admin/documents');
		await expectArea(page, 'admin', 'handbook › back');
		// Forms is its own Admin tab.
		await click(page, page.locator('.side .nav:not(.nav-tools) a', { hasText: 'Forms' }));
		assert.equal(path(page), '/admin/forms');
		await expectArea(page, 'admin', 'Admin › Forms');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/admin/forms');
		// An old bookmark to a written document (and the old list) keeps Admin.
		await visit(page, `/staff/documents/${seed.studentHandbook}`);
		await expectArea(page, 'admin', 'bookmark /staff/documents/<slug> from Admin');
		await visit(page, '/staff/documents');
		assert.equal(path(page), '/admin/documents', 'the old list takes Admin to the one list');
		await expectArea(page, 'admin', 'bookmark /staff/documents from Admin');
		// Teacher › Documents stays Teacher.
		await switchArea(page, 'staff');
		await click(page, page.locator('.side .nav:not(.nav-tools) a', { hasText: 'Documents' }));
		assert.equal(path(page), '/documents');
		await expectArea(page, 'staff', 'Teacher › Documents');
		// Review drafts: the review list and a document in it stay Teacher, with Documents lit.
		await click(page, page.locator('.shell-d .ahead a', { hasText: 'Review drafts' }));
		assert.equal(path(page), '/staff/documents');
		await expectArea(page, 'staff', 'Teacher › Documents › Review drafts');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/documents');
		await click(page, page.locator(`.shell-d tr[data-href="/staff/documents/${seed.handbook}"]`));
		await expectArea(page, 'staff', 'Teacher › Documents › handbook');
		await visit(page, `/staff/documents/${seed.studentHandbook}`);
		await expectArea(page, 'staff', 'bookmark /staff/documents/<slug> from Teacher');
		// A deep link with no hint (a fresh browser) falls back to the page's natural area.
		await context.clearCookies({ name: 'portal_area' });
		await visit(page, '/staff/documents');
		await expectArea(page, 'staff', 'deep link, admin+teacher');
		await context.close();
	}
	{
		const { context, page } = await open('office');
		await visit(page, '/staff/documents');
		assert.equal(path(page), '/admin/documents');
		await expectArea(page, 'admin', 'deep link, admin only');
		await visit(page, `/staff/documents/${seed.studentHandbook}`);
		await expectArea(page, 'admin', 'bookmark to a written document, admin only');
		await visit(page, '/admin/documents?tab=forms');
		assert.equal(path(page), '/admin/forms', 'old Forms tab link');
		await expectArea(page, 'admin', 'old Forms tab link');
		await context.close();
	}

	// (b) Messages from the pinned tools slot: never changes the area, at every layout, to the right inbox.
	for (const layout of [{ name: 'expanded', width: 1440 }, { name: 'collapsed', width: 1440, collapsed: true }, { name: 'phone', width: 390 }]) {
		const cases = [
			{ who: 'headTeacher', start: '/admin/families', area: 'admin', inbox: '/staff/messages' },
			{ who: 'headTeacher', start: '/staff/attendance', area: 'staff', inbox: '/staff/messages' },
			{ who: 'office', start: '/admin/calendar', area: 'admin', inbox: '/staff/messages' },
			{ who: 'ada', start: '/g/calendar', area: 'family', inbox: '/g/messages' },
			{ who: 'student', start: '/s', area: 'family', inbox: '/s/messages' },
			{ who: 'teacherParent', start: '/g/students', area: 'family', inbox: '/g/messages' },
			{ who: 'teacherParent', start: '/staff/classes', area: 'staff', inbox: '/staff/messages' },
		];
		for (const c of cases) {
			const note = `${layout.name} ${c.who} from ${c.start}`;
			const { context, page } = await open(c.who, layout);
			await visit(page, c.start);
			await expectArea(page, c.area, note);
			// Messages is never one of an area's tabs.
			assert.equal(await page.locator('.side .nav:not(.nav-tools) a[href$="/messages"]').count(), 0, `${note}: no Messages tab in the area`);
			let tool;
			if (layout.width < 760) {
				await page.locator('[data-mobile-toggle]').click();
				tool = page.locator('#mmenu a.nav-tool');
				assert.equal(await tool.count(), 1, `${note}: one Messages in the phone menu`);
				assert.ok(await tool.isVisible(), `${note}: phone Messages visible`);
				assert.equal(await page.locator('#mmenu a:not(.nav-tool)[href$="/messages"]').count(), 0, `${note}: no Messages in phone sections`);
				await shot(page, `phone-menu-${c.who}-${c.area}`);
			} else {
				tool = page.locator('.side .nav-tools a');
				assert.equal(await tool.count(), 1, `${note}: one Messages tool`);
				assert.ok(await tool.isVisible(), `${note}: Messages visible`);
				const [box, side] = [await tool.boundingBox(), await page.locator('.shell-d .side').boundingBox()];
				assert.ok(box.x >= side.x && box.x + box.width <= side.x + side.width + 0.5 && box.y + box.height <= side.y + side.height, `${note}: inside the sidebar`);
				assert.equal(await tool.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true, `${note}: no overflow`);
			}
			assert.equal(await tool.getAttribute('href'), c.inbox, `${note}: inbox`);
			await click(page, tool);
			assert.equal(path(page), c.inbox, note);
			await expectArea(page, c.area, `${note} → Messages`);
			if (layout.width >= 760) {
				assert.equal(await page.locator('.side .nav-tools a').getAttribute('aria-current'), 'page', `${note}: Messages highlighted`);
				await shot(page, `messages-${layout.name}-${c.who}-${c.area}`);
			}
			if (c.who === 'teacherParent') {
				// Two inboxes, one Messages: the page tabs between them, still in the same area.
				const other = c.inbox === '/g/messages' ? '/staff/messages' : '/g/messages';
				await click(page, page.locator(`.${layout.width < 760 ? 'shell-m' : 'shell-d'} .ptabs a[href="${other}"]`));
				assert.equal(path(page), other);
				await expectArea(page, c.area, `${note} → other inbox`);
			}
			await context.close();
		}
	}

	// Unread badges stay on the pinned Messages and add up both inboxes.
	{
		const { context, page } = await open('teacherParent');
		await page.route('**/api/badges', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ '/staff/messages': 2, '/g/messages': 1 }) }));
		await visit(page, '/staff');
		await page.waitForFunction(() => document.querySelector('.side .nav-tools a .nav-badge')?.textContent === '3');
		await click(page, page.locator('.side .nav:not(.nav-tools) a', { hasText: 'Attendance' }));
		await page.waitForFunction(() => document.querySelector('.side .nav-tools a .nav-badge')?.textContent === '3');
		await context.close();
	}

	// (c) The invariant: in every area a person has, clicking every tab keeps that area, with the tab highlighted.
	for (const who of ['headTeacher', 'office', 'developer', 'ada', 'teacherParent', 'teacher', 'student', 'pat']) {
		const { context, page } = await open(who);
		await visit(page, '/account');
		const areas = await page.locator('.side .area-list a').count()
			? await page.locator('.side .area-list a').evaluateAll((links) => links.map((link) => link.dataset.area))
			: [await areaOf(page)];
		for (const key of areas) {
			if (areas.length > 1) await switchArea(page, key);
			const hrefs = await page.locator('.side .nav:not(.nav-tools) a').evaluateAll((links) => links.map((link) => link.getAttribute('href')));
			for (const href of hrefs) {
				await click(page, page.locator(`.side .nav:not(.nav-tools) a[href="${href}"]`));
				await expectArea(page, key, `${who}: ${key} tab ${href}`);
				assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), href, `${who}: ${href} highlighted`);
			}
			// And the pinned tools.
			for (const href of await page.locator('.side .nav-tools a').evaluateAll((links) => links.map((link) => link.getAttribute('href')))) {
				await click(page, page.locator(`.side .nav-tools a[href="${href}"]`));
				await expectArea(page, key, `${who}: ${key} tool ${href}`);
			}
		}
		await context.close();
	}

	// Phone menu: a link under a section's heading opens that section's area, even a page two areas share.
	{
		const { context, page } = await open('headTeacher', { width: 390 });
		await visit(page, '/staff/attendance');
		await expectArea(page, 'staff', 'phone teacher');
		for (const [key, href] of [['admin', '/admin/documents'], ['staff', '/documents'], ['admin', '/admin/forms'], ['admin', '/admin/classes'], ['family', '/home']]) {
			await page.locator('[data-mobile-toggle]').click();
			await click(page, page.locator(`#mmenu a[data-area="${key}"][href="${href}"]`));
			await expectArea(page, key, `phone menu ${key} ${href}`);
			assert.equal(await page.locator('.portal-shell.menu-open').count(), 0, 'menu closes after navigating');
		}
		await context.close();
	}
	assert.deepEqual(errors, []);
	console.log('Sidebar areas passed: tabs keep their area; Messages pinned for every area (expanded, collapsed, phone)');
} finally {
	await browser.close();
}

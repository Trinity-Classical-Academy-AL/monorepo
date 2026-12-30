import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';

// Developer → Emails: Templates and Audit log, from the sidebar and the page tabs; search, filters,
// the detail sheet (sandboxed body, Resend link, legacy rows without a body) and access.
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const mark = seed.mailMark;
const shots = process.env.EMAILS_SHOTS_DIR;
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });

async function open(cookie, width) {
	const context = await browser.newContext({ viewport: { width, height: width > 800 ? 960 : 844 } });
	await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
	await context.addCookies([{ name: 'tca_family_session', value: cookie, url: base }]);
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	return { context, page };
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: false }); };
const noOverflow = async (page, label) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${label}: no sideways scroll`);
const rows = (page) => page.locator('.al-t:visible tbody tr');
const subjects = async (page) => (await rows(page).locator('td.al-subj').allInnerTexts()).filter((text) => text.includes(mark)).map((text) => text.replace(` ${mark}`, ''));
const choose = async (page, label, option) => {
	// The pills hydrate on idle: retry the click until the list opens.
	const item = page.locator('.fsel-item:visible', { hasText: option }).first();
	for (let tries = 0; tries < 20 && !(await item.isVisible()); tries++) {
		await page.locator('button.fsel:visible', { hasText: label }).click();
		await item.waitFor({ timeout: 500 }).catch(() => {});
	}
	// Long lists are searchable: narrow first, as a person would.
	const search = page.locator('.fsel-q:visible');
	if (await search.count()) await search.fill(option);
	await item.click();
};

try {
	// Access stays developer-only: an admin without Developer access is turned away.
	{
		const { context, page } = await open(seed.cookies.office, 1440);
		await page.goto(`${base}/developer/emails/log`);
		assert.match(new URL(page.url()).pathname, /^\/no-access/);
		await context.close();
	}

	for (const width of [1440, 390]) {
		const { context, page } = await open(seed.cookies.developer, width);
		const label = `${width}px`;
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));

		// Templates first: the sidebar and the tabs both lead to each view.
		await page.goto(`${base}/developer/emails`, { waitUntil: 'networkidle' });
		await page.locator('h1:visible', { hasText: 'Emails' }).waitFor();
		const tabs = page.locator('[aria-label="Emails"]:visible');
		assert.equal(await tabs.getByRole('tab', { name: 'Templates' }).getAttribute('aria-current'), 'page');
		await page.locator('.et-main:visible .h2').waitFor();
		await noOverflow(page, `${label} templates`);
		await shot(page, `templates-${width}`);
		if (width === 1440) {
			assert.equal(await page.locator('.side nav a[href="/developer/emails/log"]').innerText(), 'Email audit log');
			// The list filters as you type and picks an email.
			await page.locator('[data-et-find]:visible').fill('tour booked');
			assert.equal(await page.locator('.et-list:visible [data-et-item]:not([hidden])').count(), 1);
			await page.locator('.et-list:visible a.et-item', { hasText: 'Tour booked' }).click();
			await page.waitForURL((url) => url.searchParams.get('email') === 'tour.booked');
			await page.locator('.et-main:visible .h2', { hasText: 'Tour booked' }).waitFor();
			await page.locator('.et-main:visible').getByRole('link', { name: 'Edit copy' }).click();
			await page.waitForURL((url) => url.searchParams.get('view') === 'edit');
			await page.locator('[data-dc-subject]:visible').waitFor();
			// Its volume links into the audit log, filtered to it.
			await page.locator('.et-meta:visible').getByRole('link', { name: 'View in audit log' }).click();
			await page.waitForURL((url) => url.pathname === '/developer/emails/log' && url.searchParams.get('template') === 'tour.booked');
			assert.deepEqual(await subjects(page), ['Your Trinity tour time', 'Rejected tour']);
			// The old Sent tab's links land in the audit log.
			await page.goto(`${base}/developer/emails?email=tour.booked&view=sent`);
			await page.waitForURL((url) => url.pathname === '/developer/emails/log' && url.searchParams.get('template') === 'tour.booked');
			await page.goto(`${base}/developer/emails`, { waitUntil: 'networkidle' });
		} else {
			await page.locator('button.fsel:visible', { hasText: 'Email' }).waitFor();
		}

		// Audit log tab; the URL survives a reload.
		await tabs.getByRole('tab', { name: 'Audit log' }).click();
		await page.waitForURL((url) => url.pathname === '/developer/emails/log');
		await page.reload({ waitUntil: 'networkidle' });
		assert.equal(await page.locator('[aria-label="Emails"]:visible').getByRole('tab', { name: 'Audit log' }).getAttribute('aria-current'), 'page');
		await page.locator('.al-stats:visible').waitFor();
		await page.locator('.al-top:visible', { hasText: 'Most sent emails' }).waitFor();
		// CI's database also holds every email the unit tests and earlier flows logged (each admin gets
		// staff alerts), which can push the 3-day-old legacy row past the first page: list them all.
		if (await page.locator('a.btn:visible', { hasText: /^Load \d+ more$/ }).count()) {
			await page.goto(`${base}/developer/emails/log?limit=2000`, { waitUntil: 'networkidle' });
			await page.locator('.al-stats:visible').waitFor();
		}
		assert.deepEqual(await subjects(page), ['Your Trinity tour time', 'New inquiry', 'Rejected tour', 'Missing work', 'Legacy alert'], 'newest first, legacy rows included');
		// Labels: catalog names, staff alerts, and legacy rows without a key.
		const emailCell = (subject) => rows(page).filter({ hasText: `${subject} ${mark}` }).locator('td.al-email');
		assert.equal(await emailCell('New inquiry').innerText(), 'New inquiry (staff alert)');
		assert.equal(await emailCell('Legacy alert').innerText(), 'Unlabeled (legacy)');
		await noOverflow(page, `${label} audit log`);
		await shot(page, `log-${width}`);

		// Search (server-side) by recipient.
		await page.locator('.tools:visible input[name="q"]').fill(`ada-${mark}`);
		await page.waitForURL((url) => url.searchParams.get('q') === `ada-${mark}`);
		await page.waitForFunction((m) => [...document.querySelectorAll('.al-t tbody td.al-subj')].filter((td) => td.checkVisibility() && td.textContent.includes(m)).length === 3, mark);
		assert.deepEqual(await subjects(page), ['Your Trinity tour time', 'Missing work', 'Legacy alert']);
		// Summary follows the search.
		assert.equal(await page.locator('.al-stat:visible').first().locator('.v').innerText(), '3');

		// Filter by result, then by email (template); Clear resets.
		await page.locator('.tools:visible input[name="q"]').fill(mark);
		await page.waitForURL((url) => url.searchParams.get('q') === mark);
		await page.waitForFunction((m) => [...document.querySelectorAll('.al-t tbody td.al-subj')].filter((td) => td.checkVisibility() && td.textContent.includes(m)).length === 5, mark);
		await choose(page, 'Result', 'Rejected');
		await page.waitForURL((url) => url.searchParams.get('result') === 'failed');
		await page.locator('button.fsel[aria-label="Result: Rejected"]:visible').waitFor();
		await rows(page).first().waitFor();
		assert.deepEqual(await subjects(page), ['Rejected tour']);
		// The Attempts tile clears the result filter.
		await page.locator('a.al-stat:visible').first().click();
		await page.waitForURL((url) => !url.searchParams.has('result'));
		await page.locator('button.fsel[aria-label="Result: Any"]:visible').waitFor();
		await choose(page, 'Email', 'Unlabeled (legacy)');
		await page.waitForURL((url) => url.searchParams.get('template') === '_none');
		await page.waitForFunction(() => document.querySelectorAll('.al-t tbody tr').length > 0);
		assert.deepEqual(await subjects(page), ['Legacy alert']);

		// A legacy row: no body, no Resend id, explained.
		await rows(page).filter({ hasText: `Legacy alert ${mark}` }).click();
		await page.waitForURL((url) => url.searchParams.has('entry'));
		const sheet = page.locator('.ssheet:visible');
		await sheet.getByText('Body not captured — sent before audit logging was added.').waitFor();
		assert.match(await sheet.innerText(), /Unlabeled \(legacy\)/);
		assert.match(await sheet.innerText(), /No message id/);
		assert.match(await sheet.innerText(), /(CST|CDT)/, 'Central time');
		await page.keyboard.press('Escape');
		await page.waitForURL((url) => !url.searchParams.has('entry'));

		// A sent row: the body renders sandboxed (its script never runs) and Resend links out.
		await page.locator('.al-clear:visible').click();
		await page.waitForURL((url) => !url.searchParams.has('template') && !url.searchParams.has('q'));
		await page.locator('.tools:visible input[name="q"]').fill(mark);
		await page.waitForURL((url) => url.searchParams.get('q') === mark);
		await rows(page).filter({ hasText: `Your Trinity tour time ${mark}` }).waitFor();
		await rows(page).filter({ hasText: `Your Trinity tour time ${mark}` }).click();
		await page.waitForURL((url) => url.searchParams.has('entry'));
		const frame = sheet.locator('iframe.al-frame');
		await frame.waitFor();
		assert.equal(await frame.getAttribute('sandbox'), '', 'fully sandboxed');
		assert.match(await frame.getAttribute('srcdoc'), /Hello Ada, you are booked/);
		await page.waitForTimeout(300);
		assert.notEqual(await page.title(), 'pwned', 'scripts in a logged body never run');
		assert.equal(await sheet.getByRole('link', { name: `re_${mark}` }).getAttribute('href'), `https://resend.com/emails/re_${mark}`);
		assert.match(await sheet.innerText(), /Tour booked/);
		assert.equal(await sheet.getByRole('link', { name: 'Check status' }).count(), 0, 'no Resend key here, so no status check');
		await noOverflow(page, `${label} sheet`);
		await shot(page, `sheet-${width}`);
		await sheet.getByRole('link', { name: 'Close' }).click();
		await page.waitForURL((url) => !url.searchParams.has('entry'));

		// A staff alert has a text body only.
		await rows(page).filter({ hasText: `New inquiry ${mark}` }).click();
		await sheet.locator('pre.al-text', { hasText: 'Name: Ada' }).waitFor();
		assert.equal(await sheet.locator('iframe').count(), 0);

		assert.deepEqual(errors, [], `${label}: no page errors`);
		await context.close();
	}
	console.log('emails audit log e2e: ok');
} finally {
	await browser.close();
}

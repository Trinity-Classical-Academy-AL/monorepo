// The public announcement banner has no dismiss control and ignores old stored dismissals.
// Run after `npm run build`: node tests/e2e/banner-not-dismissible.playwright.mjs
// Serves dist/ through request interception; no database, network or email is used.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { chromium } from 'playwright';

const base = 'http://127.0.0.1:4499';
const publicRoot = resolve('dist');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const banner = {
	active: true,
	version: 'info-night-v1',
	text: 'New Family Info Night · Thursday, January 21 · 7:00 PM',
	clickAction: 'flyer',
	url: '',
	flyer: null,
	modal: { title: 'New Family Information Night', whenLabel: 'Thursday, January 21, 2027 · 7:00 PM', location: 'Trinity campus', description: 'Meet our teachers.', rsvpUrl: '', rsvpLabel: 'RSVP', secondaryUrl: '', secondaryLabel: '' },
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
try {
	for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
		const site = await browser.newContext({ viewport });
		await site.route('**/*', async (route) => {
			const url = new URL(route.request().url());
			if (url.origin !== base) return route.abort();
			if (url.pathname === '/api/banner') return route.fulfill({ json: banner });
			const path = resolve(publicRoot, url.pathname === '/' ? 'index.html' : '.' + url.pathname);
			if (!path.startsWith(publicRoot + '/')) return route.abort();
			try { await route.fulfill({ body: readFileSync(path), contentType: mime[extname(path)] || 'application/octet-stream' }); }
			catch { await route.abort(); }
		});
		// A visitor who dismissed this exact banner version before the change.
		await site.addInitScript((version) => {
			localStorage.setItem('tca:banner:dismissed', version);
			localStorage.setItem('tca_newsletter_state', 'dismissed'); // keep the newsletter modal out of the way
		}, banner.version);
		const page = await site.newPage();
		await page.goto(`${base}/`);
		const bar = page.locator('[data-banner-bar]');
		await bar.waitFor({ state: 'visible' });
		assert.match(await bar.innerText(), /New Family Info Night/);
		assert.equal(await page.locator('[data-banner-dismiss]').count(), 0, 'no dismiss control');
		assert.equal(await bar.locator('button').count(), 0, 'the banner bar has no buttons');
		assert.equal(await page.getByRole('button', { name: /dismiss/i }).count(), 0);

		// The detail dialog still opens and closes, and closing it leaves the banner in place.
		await bar.getByText('View details', { exact: true }).click();
		const modal = page.getByRole('dialog');
		await modal.waitFor({ state: 'visible' });
		await page.keyboard.press('Escape');
		assert.equal(await modal.isVisible(), false);
		await bar.getByText('View details', { exact: true }).click();
		await modal.waitFor({ state: 'visible' });
		await modal.getByRole('button', { name: 'Close' }).filter({ visible: true }).first().click();
		assert.equal(await modal.isVisible(), false);
		assert.equal(await bar.isVisible(), true, 'closing the dialog does not hide the banner');

		// Nothing new is written, and the banner is still there after a reload.
		assert.equal(await page.evaluate(() => localStorage.getItem('tca:banner:dismissed')), banner.version);
		await page.reload();
		await bar.waitFor({ state: 'visible' });
		await site.close();
	}
	console.log('banner stays visible with an old dismissed value; no dismiss control; dialog close works');
} finally {
	await browser.close();
}

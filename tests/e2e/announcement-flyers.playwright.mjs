// The composer's flyer box in a real browser, against the portal dev server after seed.mjs.
// Nothing is saved: these only pick, replace and remove files before Save.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const png = (name) => ({ name, mimeType: 'image/png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(64).fill(0)]) });
const pdf = { name: 'night.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF') };
// A one-page PDF pdf.js can draw (it rebuilds the missing xref table).
const tinyPdf = { name: 'tiny.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 400]/Contents 4 0 R>>endobj\n4 0 obj<</Length 35>>stream\n0 0.4 0.2 rg 20 20 260 360 re f\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF') };
const browser = await chromium.launch();
const errors = [];
const open = async ({ hangWorker = false } = {}) => {
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	await context.addCookies([{ name: 'tca_family_session', value: seed.cookies.office, url: base }]);
	const page = await context.newPage();
	page.on('pageerror', (error) => errors.push(String(error)));
	// A worker that never answers: pdf.js waits forever.
	if (hangWorker) await page.route(/pdf\.worker/, () => {});
	await page.goto(`${base}/admin/announcements/new`);
	return page;
};
const box = (page) => page.locator('[data-fly] >> visible=true').first();
const state = (page) => page.evaluate(() => {
	const form = [...document.querySelectorAll('form.an')].find((node) => node.offsetParent);
	return {
		state: form.querySelector('[data-fly]').dataset.state,
		name: form.querySelector('[data-fly-name]').textContent,
		file: form.querySelector('[data-an-flyer]').files[0]?.name ?? '',
		error: form.querySelector('[data-an-fly-error]').hidden ? '' : form.querySelector('[data-an-fly-error]').textContent,
		alt: form.querySelector('textarea[name="flyerAlt"]').value,
		saveDisabled: document.querySelector('button[form="an-form"][value="no"]').disabled,
	};
});
const pick = async (page, file) => { await page.locator('[data-an-flyer]').first().setInputFiles(file); await page.waitForTimeout(200); };

try {
	// A rejected second pick keeps the first one attached and says why.
	let page = await open();
	await pick(page, png('night.png'));
	await page.waitForFunction(() => [...document.querySelectorAll('[data-fly-name]')].some((node) => node.textContent === 'night.png'));
	assert.equal((await state(page)).file, 'night.png');
	await pick(page, { name: 'notes.docx', mimeType: 'application/msword', buffer: Buffer.from('PK\x03\x04 not a flyer') });
	let now = await state(page);
	assert.match(now.error, /Flyer must be a PDF, PNG or JPG under 4 MB/);
	assert.equal(now.state, 'file');
	assert.equal(now.name, 'night.png', 'the card still shows the file that will upload');
	assert.equal(now.file, 'night.png', 'and that file is still attached');

	// Replacing the flyer clears the old description; it described the old file.
	await page.locator('textarea[name="flyerAlt"] >> visible=true').first().fill('Old flyer: Friday 6 PM');
	await pick(page, png('other.png'));
	assert.equal((await state(page)).alt, '');
	await page.close();

	// A PDF whose preview never finishes: Remove frees Save at once, and a stuck preview gives up.
	page = await open({ hangWorker: true });
	await pick(page, pdf);
	assert.equal((await state(page)).saveDisabled, true, 'Save waits for the preview');
	await box(page).locator('[data-fly-remove]').click();
	now = await state(page);
	assert.equal(now.saveDisabled, false, 'Remove frees Save');
	assert.equal(now.state, 'empty');
	await pick(page, pdf);
	await page.waitForFunction(() => !document.querySelector('button[form="an-form"][value="no"]').disabled, null, { timeout: 15000 });
	now = await state(page);
	assert.equal(now.file, 'night.pdf', 'the PDF stays attached without a preview');
	await page.close();

	// A saved flyer with a description: Remove → new file starts with no description; Replace → Remove → Undo
	// brings the saved description back; the error goes away on Undo. A rejected pick doesn't cancel a PDF preview.
	page = await open();
	await page.locator('input[name="title"] >> visible=true').first().fill('Flyer composer test');
	await page.locator('[data-an-editor] >> visible=true').first().click();
	await page.keyboard.type('Hello.');
	await pick(page, png('saved.png'));
	await page.locator('textarea[name="flyerAlt"] >> visible=true').first().fill('Saved flyer words');
	await Promise.all([page.waitForURL(/saved=1/), page.locator('button[form="an-form"][value="no"] >> visible=true').first().click()]);
	await page.waitForLoadState('networkidle');
	assert.equal((await state(page)).alt, 'Saved flyer words');
	await pick(page, png('replacement.png'));
	await box(page).locator('[data-fly-remove]').click();
	await pick(page, { name: 'notes.docx', mimeType: 'application/msword', buffer: Buffer.from('PK\x03\x04 nope') });
	await box(page).locator('[data-fly-restore]').click();
	now = await state(page);
	assert.equal(now.state, 'file');
	assert.equal(now.name, 'saved.png');
	assert.equal(now.alt, 'Saved flyer words', 'Undo brings back the saved description');
	assert.equal(now.error, '', 'and clears the error');
	await box(page).locator('[data-fly-remove]').click();
	await pick(page, png('new.png'));
	assert.equal((await state(page)).alt, '', 'a new file after Remove starts without the old description');
	await pick(page, tinyPdf);
	await pick(page, { name: 'photo.heic', mimeType: 'image/heic', buffer: Buffer.from('\0\0\0\x18ftypheic0000') });
	await page.waitForFunction(() => !document.querySelector('button[form="an-form"][value="no"]').disabled && document.querySelector('[data-an-thumb]').files.length === 1, null, { timeout: 15000 });
	now = await state(page);
	assert.equal(now.file, 'tiny.pdf', 'the PDF stays attached');
	assert.doesNotMatch(await box(page).locator('[data-fly-size]').textContent(), /making a preview/);
	page.once('dialog', (dialog) => dialog.accept());
	await Promise.all([page.waitForURL(/removed=1/), box(page).locator('xpath=ancestor::form//button[@value="delete"]').click()]);
	await page.close();
	assert.deepEqual(errors, []);
	console.log('announcement flyer composer: ok');
} finally {
	await browser.close();
}

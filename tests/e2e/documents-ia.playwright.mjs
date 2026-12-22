// Documents, one model: Admin › Documents lists written and uploaded documents together (category
// filter), "New document" offers Write it here or Upload a file with the same fields, Forms is its own
// Admin tab (old ?tab=forms links redirect), /documents is one page for families and staff, and old
// addresses (/staff/documents/<slug>, /g/documents) keep working without moving anyone's area.
// DOCS_SHOTS=<dir> also saves desktop and phone screenshots for review.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const shots = process.env.DOCS_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
const errors = [];
const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');

async function open(who, width = 1440) {
	const context = await browser.newContext({ viewport: { width, height: 900 } });
	await context.addCookies([{ name: 'tca_family_session', value: seed.cookies[who], url: base }]);
	const page = await context.newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
	return { context, page };
}
const hydrated = (page) => page.waitForFunction(() => [...document.querySelectorAll('astro-island')].every((island) => !island.hasAttribute('ssr')
	&& (!island.firstElementChild || Object.keys(island.firstElementChild).some((key) => key.startsWith('__reactFiber')))));
async function visit(page, path) { const response = await page.goto(base + path, { waitUntil: 'networkidle' }); await hydrated(page); return response; }
const shell = (page) => page.viewportSize().width >= 760 ? '.shell-d' : '.shell-m';
const path = (page) => new URL(page.url()).pathname;
/** Wait for the address bar (client-router navigations replace or push it without a load event). */
const urlLike = (page, pattern) => page.waitForFunction(([source, flags]) => new RegExp(source, flags).test(location.href), [pattern.source, pattern.flags]);
const area = (page) => page.locator('[data-portal-area]').getAttribute('data-portal-area');
const texts = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => node.textContent.replace(/\s+/g, ' ').trim()));
/** Nothing spills sideways: the page, the visible sheet and the table box. */
async function noOverflow(page, note) {
	const bad = await page.evaluate(() => {
		const out = [];
		if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) out.push(`page ${document.documentElement.scrollWidth}>${document.documentElement.clientWidth}`);
		for (const node of document.querySelectorAll('.ssheet, .doc-pick-card, .doc-row, .ahead, .tools')) {
			if (!node.getClientRects().length) continue;
			const box = node.getBoundingClientRect();
			if (box.right > window.innerWidth + 1) out.push(`${node.className} right ${Math.round(box.right)}>${window.innerWidth}`);
			// The phone filter strip bleeds to the screen edges on purpose (.m .filters); its box still can't leave the screen.
			if (!node.matches('.tools') && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== 'auto') out.push(`${node.className} scroll ${node.scrollWidth}>${node.clientWidth}`);
		}
		return out;
	});
	assert.deepEqual(bad, [], `${note}: no overflow`);
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };

try {
	// 1. Admin › Documents: both kinds in one table, one vocabulary, a category filter.
	for (const width of [1440, 390]) {
		const { context, page } = await open('office', width);
		await visit(page, '/admin/documents');
		assert.equal(await area(page), 'admin');
		const s = shell(page);
		if (width >= 760) {
			assert.deepEqual((await texts(page.locator(`${s} table.t thead th`))), ['Document', 'Category', 'Who can see it', 'Status', 'Updated']);
			assert.equal(await page.locator(`${s} .atabs`).count(), 0, 'no format tabs');
		}
		const row = (id) => page.locator(`${s} tr[data-row="${id}"]`);
		// Written (Page) and uploaded (PDF) rows side by side.
		assert.ok(await page.locator(`${s} tr[data-kind="page"]`).count() >= 3, 'written documents listed');
		assert.ok(await page.locator(`${s} tr[data-kind="file"]`).count() >= 4, 'uploaded files listed');
		const handbookRow = page.locator(`${s} tr[data-href="/staff/documents/${seed.studentHandbook}"]`);
		assert.match(await handbookRow.innerText(), /Page[\s\S]*Handbooks & policies[\s\S]*Families and staff[\s\S]*Published/i);
		assert.match(await page.locator(`${s} tr[data-href="/staff/documents/${seed.staffPolicy}"]`).innerText(), /Staff only/);
		assert.match(await row(seed.publicDoc).innerText(), /PDF[\s\S]*Handbooks & policies[\s\S]*Families and staff/);
		assert.match(await row(seed.supplyDoc).innerText(), /Supply lists[\s\S]*3rd grade families/);
		assert.match(await row(seed.privateDoc).innerText(), /Report cards[\s\S]*One family/);
		assert.match(await row(seed.draftDoc).innerText(), /General info[\s\S]*Draft/, '"Forms and info" reads General info');
		assert.doesNotMatch(await page.locator(`${s} table.t`).innerText(), /Everyone|Forms and info/);
		await noOverflow(page, `admin list ${width}`);
		await shot(page, `admin-documents-${width}`);
		// Filter by category: the pill, then only that category.
		if (width >= 760) {
			await visit(page, '/admin/documents'); // fresh layout after the full-page screenshot
			await page.locator(`${s} .filters button`).first().click();
			const options = await page.getByRole('option').allInnerTexts();
			assert.deepEqual(options, ['All', 'Handbooks & policies', 'Calendars', 'Supply lists', 'Report cards', 'Letters', 'General info'].filter((name) => options.includes(name)), 'categories in order');
			assert.ok(options.includes('Calendars'));
			// A DOM click: Playwright's own scroll-into-view moves the popover's scroll parent first.
			await page.getByRole('option', { name: 'Calendars', exact: true }).evaluate((node) => node.click());
			await urlLike(page, /category=Calendars/);
			await hydrated(page);
		} else await visit(page, '/admin/documents?category=Calendars');
		assert.deepEqual([...new Set(await texts(page.locator(`${s} tr[data-row] td:nth-child(2)`)))], ['Calendars'], 'only Calendars');
		assert.equal(await row(seed.calendarDoc).count(), 1);
		await visit(page, '/admin/documents?category=Handbooks%20%26%20policies');
		assert.ok(await page.locator(`${s} tr[data-kind="page"]`).count() >= 1 && await row(seed.publicDoc).count() === 1, 'a category holds both kinds');
		await context.close();
	}

	// 2. New document: one button, two choices, the same fields either way, the right toast for each action.
	for (const width of [1440, 390]) {
		const { context, page } = await open('office', width);
		await visit(page, '/admin/documents');
		const s = shell(page);
		await page.locator(`${s} .ahead a`, { hasText: 'New document' }).click();
		await urlLike(page, /sheet=new/);
		const sheet = page.locator('.ssheet:visible');
		await sheet.waitFor();
		const cards = await texts(sheet.locator('.doc-pick-card'));
		assert.equal(cards.length, 2);
		assert.match(cards[0], /^Write it here ?Best for handbooks and policies\. Edit it, review with staff, publish new versions\. Families can read it on any screen and print or save a PDF\.$/);
		assert.match(cards[1], /^Upload a file ?Best for finished files: calendars, supply lists, letters, report cards\.$/);
		await noOverflow(page, `chooser ${width}`);
		await shot(page, `new-document-chooser-${width}`);
		// Write it here.
		await sheet.locator('.doc-pick-card', { hasText: 'Write it here' }).click();
		await urlLike(page, /sheet=write/);
		const write = page.locator('.ssheet:visible');
		await write.waitFor();
		assert.deepEqual(await texts(write.locator('.field > .lbl, .field > legend.lbl')), ['Title', 'Category', 'Who can see it']);
		assert.deepEqual(await texts(write.locator('.doc-vis .chip')), ['Public', 'Families and staff', 'Staff only']);
		assert.equal(await write.locator('.doc-vis input[value="families"]').isChecked(), true, 'new documents start at Families and staff, never Public');
		assert.ok(await write.getByText('Admins always see everything.').isVisible());
		assert.equal(await write.locator('select[disabled] option').innerText(), 'Handbooks & policies');
		await noOverflow(page, `write sheet ${width}`);
		await shot(page, `new-document-write-${width}`);
		if (width >= 760) {
			const title = `Field trip policy ${Date.now()}`;
			await write.locator('input[name="title"]').fill(title);
			await write.locator('.chip', { hasText: 'Staff only' }).click();
			assert.ok(await write.getByText('Teachers and admins, after signing in. Families cannot see it.').isVisible(), 'helper follows the choice');
			await write.getByRole('button', { name: 'Create draft' }).click();
			await urlLike(page, /\/staff\/documents\/field-trip-policy/);
			await hydrated(page);
			assert.equal(await area(page), 'admin', 'the new written document opens in Admin');
			await visit(page, '/admin/documents');
			assert.match(await page.locator(`${s} tr`, { hasText: title }).innerText(), /Page[\s\S]*Staff only[\s\S]*Draft/i);
		}
		// Upload a file.
		await visit(page, '/admin/documents?sheet=new');
		await page.locator('.ssheet:visible .doc-pick-card', { hasText: 'Upload a file' }).click();
		await urlLike(page, /sheet=upload/);
		const upload = page.locator('.ssheet:visible');
		await upload.waitFor();
		assert.deepEqual(await texts(upload.locator('.field > .lbl, .field > legend.lbl')), ['File', 'Title', 'Category', 'Who can see it']);
		assert.deepEqual(await texts(upload.locator('.doc-vis .chip')), ['Public', 'Families and staff', 'Staff only', 'One grade', 'One family']);
		assert.equal(await upload.locator('.doc-vis input[value="everyone"]').isChecked(), true, 'uploads start at Families and staff');
		assert.deepEqual(await texts(upload.locator('select[name="category"] option')), ['Handbooks & policies', 'Calendars', 'Supply lists', 'Report cards', 'Letters', 'General info']);
		assert.ok(await upload.getByText('Admins always see everything.').isVisible());
		assert.equal(await upload.locator('select[name="grade"]').isVisible(), false, 'grade only for One grade');
		await upload.locator('.chip', { hasText: 'One grade' }).click();
		assert.equal(await upload.locator('select[name="grade"]').isVisible(), true);
		await upload.locator('.chip', { hasText: 'Families and staff' }).click();
		await noOverflow(page, `upload sheet ${width}`);
		await shot(page, `new-document-upload-${width}`);
		if (width >= 760) {
			const title = `Winter letter ${Date.now()}`;
			await upload.locator('input[type=file]').setInputFiles({ name: 'winter.pdf', mimeType: 'application/pdf', buffer: pdf });
			await upload.locator('input[name="title"]').fill(title);
			await upload.locator('select[name="category"]').selectOption({ label: 'Letters' });
			await upload.getByRole('button', { name: 'Save draft' }).click();
			await page.locator('.toast', { hasText: 'Draft saved.' }).waitFor();
			assert.equal(await page.locator('.toast', { hasText: 'published' }).count(), 0, 'Save draft never says published');
			const saved = page.locator(`${s} tr`, { hasText: title });
			assert.match(await saved.innerText(), /PDF[\s\S]*Letters[\s\S]*Families and staff[\s\S]*Draft/);
			// Publish it: now the toast says so.
			await saved.click();
			await urlLike(page, /doc=/);
			// The sheet states who can read it and that no one is emailed (the box is off).
			assert.equal(await page.locator('.ssheet:visible [data-publish-sentence]').innerText(), 'Every family and all staff can read it after signing in. No one is emailed.');
			await page.locator('.ssheet:visible').getByRole('button', { name: 'Publish' }).click();
			await page.locator('.toast', { hasText: 'Document published.' }).waitFor();
		}
		await context.close();
	}

	// 3. Forms: its own Admin tab; old tab links redirect, with their sheet.
	{
		const { context, page } = await open('office');
		await visit(page, '/admin/documents?tab=forms');
		assert.equal(path(page), '/admin/forms');
		assert.equal(await area(page), 'admin');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/admin/forms');
		assert.match(await page.locator('.shell-d table.t').innerText(), /Photo release/);
		await visit(page, '/admin/documents?tab=forms&sheet=form');
		assert.equal(new URL(page.url()).search, '?sheet=form');
		await page.locator('.ssheet:visible', { hasText: 'New form' }).waitFor();
		await visit(page, '/admin/documents?tab=documents');
		assert.equal(path(page) + new URL(page.url()).search, '/admin/documents');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/admin/documents');
		const old = await context.request.get(`${base}/admin/documents?tab=forms&sheet=form`, { maxRedirects: 0 });
		assert.equal(old.status(), 301);
		assert.equal(old.headers().location, '/admin/forms?sheet=form');
		await context.close();
	}

	// 4. /documents for a family: their own files first, then categories; rows open the reader or a preview.
	for (const width of [1440, 390]) {
		const { context, page } = await open('ada', width);
		await visit(page, '/documents');
		assert.equal(await area(page), 'family');
		const s = shell(page);
		assert.equal(await page.locator(`${s} .atabs`).count(), 0, 'no tabs');
		const groups = await page.locator(`${s} .doc-group`).evaluateAll((nodes) => nodes.map((node) => node.dataset.group));
		assert.equal(groups[0], 'For your family');
		// Categories in their fixed order.
		assert.deepEqual(groups.slice(1), ['Handbooks & policies', 'Calendars', 'Supply lists', 'Report cards', 'Letters', 'General info'].filter((name) => groups.includes(name)));
		for (const name of ['Handbooks & policies', 'Calendars', 'Supply lists']) assert.ok(groups.includes(name), name);
		const group = (name) => page.locator(`${s} .doc-group[data-group="${name}"]`);
		assert.match(await group('For your family').innerText(), /Ada report card/);
		assert.match(await group('For your family').innerText(), /Only your family sees these\./);
		const handbooks = await group('Handbooks & policies').innerText();
		assert.match(handbooks, /Student handbook/);
		assert.match(handbooks, /Family handbook/);
		assert.match(await group('Supply lists').innerText(), /3rd grade supplies/);
		const all = await page.locator(`${s} main, ${s}`).first().innerText();
		assert.doesNotMatch(all, /Staff conduct policy|Draft letter/, 'no staff documents or drafts');
		await noOverflow(page, `family documents ${width}`);
		await shot(page, `family-documents-${width}`);
		// A written row opens the reader.
		assert.equal(await group('Handbooks & policies').locator(`a.doc-row[href="/documents/${seed.studentHandbook}"]`).count(), 1);
		// A file row opens the preview with a download.
		await group('Handbooks & policies').locator(`a.doc-row[href$="doc=${seed.publicDoc}"]`).click();
		await urlLike(page, new RegExp(`doc=${seed.publicDoc}`));
		const preview = page.locator('.ssheet:visible');
		await preview.waitFor();
		assert.equal(await preview.getByRole('link', { name: 'Download' }).getAttribute('href'), `/documents/file/${seed.publicDoc}`);
		if (width >= 760) assert.equal(await preview.locator('iframe').count(), 1);
		await noOverflow(page, `family preview ${width}`);
		await shot(page, `family-documents-preview-${width}`);
		await context.close();
	}
	{
		const { context, page } = await open('ada');
		const file = await context.request.get(`${base}/documents/file/${seed.privateDoc}`);
		assert.equal(file.status(), 200);
		assert.match(file.headers()['content-disposition'], /attachment/);
		// The reader for a written family document.
		await visit(page, `/documents/${seed.studentHandbook}`);
		assert.match(await page.locator('.shell-d .ahead h1').innerText(), /Student handbook/);
		assert.equal(await page.locator('.shell-d .ahead a.back').getAttribute('href'), '/documents');
		// Old family addresses land on the one page.
		await visit(page, '/g/documents?tab=library');
		assert.equal(path(page) + new URL(page.url()).search, '/documents');
		await visit(page, `/g/documents/${seed.privateDoc}`);
		assert.equal(new URL(page.url()).searchParams.get('doc'), seed.privateDoc);
		await page.locator('.ssheet:visible', { hasText: 'Ada report card' }).waitFor();
		assert.equal((await context.request.get(`${base}/g/documents/file?id=${seed.privateDoc}`)).status(), 200, 'old download link still works');
		await context.close();
	}
	{
		// Another family never sees Ada's file or another grade's list.
		const { context, page } = await open('bea');
		await visit(page, '/documents');
		const all = await page.locator('.shell-d').innerText();
		assert.doesNotMatch(all, /Ada report card|3rd grade supplies|Staff conduct policy/);
		assert.match(all, /Spring calendar/);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.privateDoc}`)).status(), 404);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.supplyDoc}`)).status(), 404);
		await context.close();
	}

	// 5. Teachers read at /documents: Families and staff files now included, staff-only marked, no family files.
	{
		const { context, page } = await open('teacher');
		await visit(page, '/documents');
		assert.equal(await area(page), 'staff');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/documents');
		const all = await page.locator('.shell-d').innerText();
		assert.match(all, /Spring calendar/, 'Families and staff files reach teachers');
		assert.match(all, /Family handbook/);
		assert.match(all, /Student handbook/);
		assert.doesNotMatch(all, /Ada report card|Draft letter/);
		assert.match(all, /3rd grade supplies/, 'One grade: those families plus staff');
		assert.equal(await page.locator('.shell-d .doc-group', { hasText: 'For your family' }).count(), 0);
		const policy = page.locator(`.shell-d a.doc-row[href="/documents/${seed.staffPolicy}"]`);
		assert.match(await policy.innerText(), /Staff only/);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.calendarDoc}`)).status(), 200);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.privateDoc}`)).status(), 404);
		await shot(page, 'teacher-documents-1440');
		await context.close();
	}

	// 6. Prospects read none of the families' documents, written or uploaded (Public only: documents-visibility).
	{
		const { context, page } = await open('pat');
		assert.equal((await context.request.get(`${base}/documents/${seed.studentHandbook}`)).status(), 404);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.calendarDoc}`)).status(), 404);
		await visit(page, '/documents');
		assert.doesNotMatch(await page.locator('.shell-d').innerText(), /Student handbook|Spring calendar|Family handbook|Staff conduct policy/);
		await context.close();
	}

	// 7. Old bookmarks to a written document keep working and never flip an admin into Teacher.
	{
		const { context, page } = await open('headTeacher');
		await visit(page, '/admin');
		const response = await visit(page, `/staff/documents/${seed.studentHandbook}`);
		assert.equal(response.status(), 200);
		assert.equal(await area(page), 'admin');
		assert.equal(await page.locator('.side .nav a[aria-current="page"]').getAttribute('href'), '/admin/documents');
		assert.equal(await page.locator('.shell-d .ahead a.back').getAttribute('href'), '/admin/documents');
		await visit(page, `/documents/${seed.studentHandbook}`);
		assert.equal(await area(page), 'admin', 'the reader from Admin stays Admin');
		await context.close();
	}

	// 8. Only a draft takes comments. A published version reads clean, without Reader view or a composer.
	const commentUi = (page) => page.locator('.sd-rail, [data-sd-composer], [data-sd-float], [data-sd-rail-open], form input[name="action"][value="comment"], form input[name="action"][value="thread-status"]').count();
	{
		const { context, page } = await open('office');
		// Published, no draft: read-only, with New draft in the header; the comment made while it was a draft isn't shown.
		await visit(page, `/staff/documents/${seed.studentHandbook}`);
		const main = page.locator('.shell-d');
		assert.equal(await main.getByRole('link', { name: 'Reader view' }).count(), 0, 'no Reader view toggle');
		assert.equal(await commentUi(page), 0, 'no comment rail, composer or comment forms on a published version');
		assert.equal(await page.locator('[data-sd-root]').count(), 0, 'select-to-comment never binds');
		assert.equal(await main.locator('[data-de-page]').count(), 0, 'read-only: nothing to edit');
		assert.equal(await main.locator('.ahead').getByRole('button', { name: 'New draft' }).count(), 1);
		assert.equal(await main.locator('.atabs').getByRole('tab', { name: /^Draft/ }).count(), 0);
		assert.doesNotMatch(await main.innerText(), new RegExp(seed.handbookNote), 'staff comments stay off the published view');
		await shot(page, 'staff-published-readonly-1440');
		// A forged comment on the published version is refused by the server and writes nothing.
		const forged = await page.evaluate(async (version) => {
			const body = new FormData();
			body.set('csrf', document.querySelector('.ahead input[name="csrf"]').value);
			body.set('action', 'comment');
			body.set('version', version);
			body.set('body', 'Forged note on a published version');
			const response = await fetch(location.pathname, { method: 'POST', body, redirect: 'manual' });
			return { status: response.status, text: await response.text() };
		}, seed.studentHandbookVersion);
		assert.equal(forged.status, 409, 'the comment action refuses a published version');
		assert.match(forged.text, /Published versions are read-only/);
		await visit(page, `/staff/documents/${seed.studentHandbook}`);
		assert.doesNotMatch(await main.innerText(), /Forged note/);

		// Published with a draft open: its Draft tab leads to it, the draft takes comments.
		await visit(page, `/staff/documents/${seed.visitorPolicy}?version=${seed.visitorPolicyVersion}`);
		assert.equal(await commentUi(page), 0);
		const toDraft = page.locator('.shell-d .atabs').getByRole('tab', { name: /^Draft/ });
		assert.equal(await toDraft.getAttribute('href'), `/staff/documents/${seed.visitorPolicy}?version=${seed.visitorDraft}`);
		assert.equal(await page.locator('.shell-d .ahead').getByRole('button', { name: 'New draft' }).count(), 0);
		await toDraft.click();
		await urlLike(page, new RegExp(`version=${seed.visitorDraft}`));
		await page.locator('.shell-d [data-sd-root]').waitFor();
		// The editor (Tiptap) mounts after the page; a selection made before then is lost when it does.
		await page.waitForFunction(() => document.querySelector('.shell-d .de-page')?.editor);
		assert.equal(await page.locator('.shell-d .sd-rail').count(), 1, 'a draft has the comment rail');
		// Select a passage, comment on it, and the thread shows in the rail.
		await page.locator('.shell-d [data-sd-page]').first().evaluate((body) => {
			const text = [...body.querySelectorAll('*'), body].flatMap((node) => [...node.childNodes]).find((node) => node.nodeType === 3 && node.textContent.includes('first section'));
			const start = text.textContent.indexOf('first section');
			const range = document.createRange();
			range.setStart(text, start); range.setEnd(text, start + 'first section'.length);
			document.getSelection().removeAllRanges(); document.getSelection().addRange(range);
			body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
		});
		await page.locator('.shell-d [data-sd-float]:not([hidden]) [data-sd-comment]').click();
		const composer = page.locator('.shell-d [data-sd-composer]');
		await composer.locator('textarea[name="body"]').fill(`Draft note ${seed.mailMark}`);
		await composer.getByRole('button', { name: 'Comment' }).click();
		await urlLike(page, /[?&]thread=/);
		assert.match(await page.locator('.shell-d .sd-rail').innerText(), new RegExp(`Draft note ${seed.mailMark}`));
		await shot(page, 'staff-draft-commenting-1440');
		await context.close();
	}
	{
		// A teacher (not an admin) on a published version with no draft: read-only, no way to start one.
		const { context, page } = await open('teacher');
		await visit(page, `/staff/documents/${seed.studentHandbook}`);
		assert.equal(await commentUi(page), 0);
		assert.equal(await page.locator('.shell-d .ahead').getByRole('button', { name: 'New draft' }).count(), 0, 'only admins start drafts');
		await context.close();
	}
	for (const who of ['ada', 'headTeacher']) {
		// Readers never see comment UI or staff comments, whoever reads.
		const { context, page } = await open(who);
		for (const slug of [seed.studentHandbook, seed.visitorPolicy]) {
			await visit(page, `/documents/${slug}`);
			assert.equal(await commentUi(page), 0, `${who}: no comment UI in the reader`);
			assert.equal(await page.locator('[data-sd-root]').count(), 0);
			const all = await page.locator('.shell-d').innerText();
			assert.doesNotMatch(all, new RegExp(`${seed.handbookNote}|Draft note|Comment`), `${who}: no comments in the reader`);
		}
		if (who === 'ada') await shot(page, 'family-reader-1440');
		await context.close();
	}

	assert.deepEqual(errors, []);
	console.log('Documents IA passed: one admin list, New document chooser, Forms tab, one /documents page, old links');
} finally {
	await browser.close();
}

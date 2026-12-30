// Documents, Phase 2: one "Who can see it" ladder for written and uploaded documents (Public, Families and
// staff, Staff only, One grade, One family). Public documents read and download without sign-in in a
// plain public page; anything else sends a signed-out visitor to sign-in without saying it exists.
// Readers never get comments. Staff only is hidden from families and tagged for staff. Prospects read
// Public only. Publishing emails no one unless the admin ticks the box, and then exactly the number shown
// (locally the dev mailer logs instead of calling Resend).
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
const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');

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
const urlLike = (page, pattern) => page.waitForFunction(([source, flags]) => new RegExp(source, flags).test(location.href), [pattern.source, pattern.flags]);
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
/** Comment UI of any kind: the rail, composer, floating button, comment forms, thread markers. */
const COMMENT_UI = '.sd-rail, .sd-rail-open, [data-sd-composer], [data-sd-float], [data-sd-rail-open], [data-sd-thread], [data-sd-root], form input[name="action"][value="comment"], form input[name="action"][value="thread-status"]';
const sentTo = async (title) => db()`select recipient, delivered, reason from email_log where template = 'document.new' and subject = ${`New document: ${title}`}`;
/** Everyone with staff or admin access, one per person: who "Email staff" reaches. */
const staffPeople = async () => (await db()`
	select count(distinct coalesce(e.person_id::text, e.email))::int as n from family_emails e join families f on f.id = e.family_id
	where f.merged_into_id is null and e.child_id is null and e.roles && array['staff', 'admin']::text[]`)[0].n;

try {
	const handbookTitle = (await db()`select title from documents where slug = ${seed.publicHandbook}`)[0].title;
	const familiesTitle = (await db()`select title from documents where slug = ${seed.studentHandbook}`)[0].title;
	const staffTitle = (await db()`select title from documents where slug = ${seed.staffPolicy}`)[0].title;

	// 1. Signed out: a Public written document reads in a plain public page, with no portal and no comments.
	{
		const { context, page } = await open(null);
		const response = await visit(page, `/documents/${seed.publicHandbook}`);
		assert.equal(response.status(), 200);
		assert.equal(new URL(page.url()).pathname, `/documents/${seed.publicHandbook}`, 'no sign-in redirect');
		assert.equal(await page.locator('h1.pub-doc-h').innerText(), handbookTitle);
		assert.ok(await page.locator('h1.pub-doc-h').isVisible(), 'the title shows on screen');
		assert.match(await page.locator('.sd-body').first().innerText(), /the first section/);
		assert.equal(await page.locator('.side, [data-portal-sidebar], .mnav, [data-portal-area]').count(), 0, 'no portal sidebar or areas');
		assert.equal(await page.getByRole('link', { name: 'Review' }).count(), 0, 'no staff links');
		assert.equal(await page.locator(COMMENT_UI).count(), 0, 'no comment UI');
		const html = await page.content();
		assert.ok(!html.includes(seed.publicNote), 'the staff note on its draft never reaches the public page');
		assert.doesNotMatch(html, /sd-rail|data-sd-thread|data-sd-composer|value="comment"|value="thread-status"|Comments go on a draft|open comment/i, 'no comment markup at all');
		assert.equal(await page.getByRole('button', { name: 'Print or save PDF' }).count(), 1);
		assert.match(await page.getByRole('link', { name: 'Sign in' }).getAttribute('href'), /^\/\?next=/);
		assert.match(response.headers()['cache-control'] ?? '', /no-cache|no-store/, 'a public page is not kept in a shared cache');
		await shot(page, 'public-reader-1440');

		// A Public file downloads and previews without sign-in.
		const file = await context.request.get(`${base}/documents/file/${seed.publicFile}`, { maxRedirects: 0 });
		assert.equal(file.status(), 200);
		assert.match(file.headers()['content-disposition'], /^attachment/);
		assert.ok((await file.body()).subarray(0, 5).equals(Buffer.from('%PDF-')));
		const inline = await context.request.get(`${base}/documents/file/${seed.publicFile}?inline=1`, { maxRedirects: 0 });
		assert.equal(inline.status(), 200);
		assert.match(inline.headers()['content-disposition'], /^inline/);

		// Everything else: sign-in, the same way whether it exists or not, never its title or content.
		const closed = [
			[`/documents/${seed.studentHandbook}`, familiesTitle],
			[`/documents/${seed.staffPolicy}`, staffTitle],
			[`/documents/${seed.publicDraftDoc}`, 'Public draft handbook'],
			['/documents/no-such-document', ''],
			['/documents', ''],
			[`/documents/file/${seed.calendarDoc}`, 'Spring calendar'],
			[`/documents/file/${seed.staffFile}`, 'Staff schedule'],
			[`/documents/file/${seed.privateDoc}`, 'Ada report card'],
			[`/documents/file/${seed.publicDraftFile}`, 'Public draft file'],
			['/documents/file/00000000-0000-4000-8000-000000000000', ''],
		];
		for (const [path, title] of closed) {
			const blocked = await context.request.get(base + path, { maxRedirects: 0 });
			assert.ok([302, 303, 307].includes(blocked.status()), `${path}: redirected (${blocked.status()})`);
			assert.equal(blocked.headers().location, `/?next=${encodeURIComponent(path)}`, `${path}: to sign-in and back`);
			const body = await blocked.text();
			if (title) assert.ok(!body.includes(title), `${path}: nothing about it leaks`);
		}
		// Following it lands on sign-in, not the document.
		await visit(page, `/documents/${seed.studentHandbook}`);
		assert.equal(new URL(page.url()).pathname, '/');
		assert.ok(!(await page.content()).includes(familiesTitle));
		// Only reading: no signed-out POST gets through.
		const post = await context.request.post(`${base}/documents/${seed.publicHandbook}`, { form: { action: 'comment' }, headers: { origin: base }, maxRedirects: 0 });
		assert.notEqual(post.status(), 200);
		await context.close();
	}

	// 2. A family reads Public and Families and staff documents in the portal, never Staff only and never comments.
	{
		const { context, page } = await open('ada');
		await visit(page, `/documents/${seed.publicHandbook}`);
		assert.equal(await page.locator('[data-portal-area]').getAttribute('data-portal-area'), 'family', 'signed in: the portal reader, area kept');
		assert.equal(await page.locator(COMMENT_UI).count(), 0);
		assert.ok(!(await page.content()).includes(seed.publicNote));
		await visit(page, `/documents/${seed.studentHandbook}`);
		assert.equal(await page.locator(COMMENT_UI).count(), 0);
		assert.ok(!(await page.content()).includes(seed.handbookNote), 'staff comments never reach families');
		assert.doesNotMatch(await page.content(), /data-sd-thread|sd-rail/);
		await visit(page, '/documents');
		const all = await page.locator('.shell-d').innerText();
		assert.match(all, /Public handbook/);
		assert.match(all, /Public calendar/);
		assert.doesNotMatch(all, /Staff schedule|Staff conduct policy|Public draft/, 'Staff only and drafts are hidden from families');
		assert.equal(await page.locator('.shell-d .badge', { hasText: 'Staff only' }).count(), 0);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.staffFile}`)).status(), 404);
		assert.equal((await context.request.get(`${base}/documents/${seed.staffPolicy}`)).status(), 404);
		await shot(page, 'family-documents-1440');
		await context.close();
	}

	// 3. Staff read Staff only, tagged so a teacher who is also a parent doesn't forward it.
	for (const who of ['teacher', 'teacherParent']) {
		const { context, page } = await open(who);
		await visit(page, '/documents');
		const row = page.locator(`.shell-d a.doc-row[href="/documents?doc=${seed.staffFile}"]`);
		assert.match(await row.innerText(), /Staff schedule[\s\S]*Staff only/, `${who}: staff file, tagged`);
		assert.match(await page.locator(`.shell-d a.doc-row[href="/documents/${seed.staffPolicy}"]`).innerText(), /Staff only/);
		assert.doesNotMatch(await page.locator(`.shell-d a.doc-row[href="/documents/${seed.publicHandbook}"]`).innerText(), /Staff only/, 'Public is not tagged');
		assert.equal((await context.request.get(`${base}/documents/file/${seed.staffFile}`)).status(), 200);
		// A teacher who is a parent sees both sides (the union of roles).
		if (who === 'teacherParent') assert.match(await page.locator('.shell-d').innerText(), /Spring calendar/);
		await context.close();
	}

	// 4. Prospects (and applicants) read Public only.
	{
		const { context, page } = await open('pat');
		await visit(page, '/documents');
		const titles = await page.locator('.shell-d a.doc-row strong').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
		assert.ok(titles.length >= 2, 'public documents are listed');
		for (const title of titles) assert.match(title, /^(Public (handbook|calendar)|Student Handbook$)/, `prospect sees Public only, not "${title}"`);
		assert.equal((await context.request.get(`${base}/documents/${seed.publicHandbook}`)).status(), 200);
		assert.equal((await context.request.get(`${base}/documents/file/${seed.publicFile}`)).status(), 200);
		for (const path of [`/documents/${seed.studentHandbook}`, `/documents/${seed.staffPolicy}`, `/documents/file/${seed.staffFile}`, `/documents/file/${seed.calendarDoc}`]) {
			assert.equal((await context.request.get(base + path)).status(), 404, path);
		}
		await context.close();
	}

	// 5. Upload: the ladder, the email box (off by default, exact count), and the publish sentence.
	{
		const { context, page } = await open('office');
		await visit(page, '/admin/documents?sheet=upload');
		const sheet = page.locator('.ssheet:visible');
		await sheet.waitFor();
		const box = sheet.locator('[data-mail-box]');
		assert.equal(await box.isChecked(), false, 'the email box starts off');
		assert.equal(await sheet.locator('[data-mail-label]').innerText(), 'Email families that it’s available');
		await sheet.locator('.chip', { hasText: 'Public' }).click();
		assert.ok(await sheet.getByText('Anyone with the link. No sign-in. Can be linked from trinityclassical.academy.').isVisible());
		assert.match(await sheet.locator('[data-mail-count]').innerText(), /^Would email \d+ famil(y|ies)( and \d+ staff)?\.$/);
		await sheet.locator('.chip', { hasText: 'Staff only' }).click();
		assert.equal(await sheet.locator('[data-mail-label]').innerText(), 'Email staff that it’s available');
		const staffCount = await staffPeople();
		assert.equal(await sheet.locator('[data-mail-count]').innerText(), `Would email ${staffCount} staff.`, 'the exact number of staff');
		await sheet.locator('.chip', { hasText: 'One grade' }).click();
		assert.equal(await sheet.locator('[data-mail-count]').innerText(), 'Choose a grade to see who it would email.');
		await shot(page, 'upload-visibility-1440');

		// Public, box off: publishing says so and emails no one.
		const quiet = `Public letter ${Date.now()}`;
		await sheet.locator('input[type=file]').setInputFiles({ name: 'letter.pdf', mimeType: 'application/pdf', buffer: pdf });
		await sheet.locator('input[name="title"]').fill(quiet);
		await sheet.locator('.chip', { hasText: 'Public' }).click();
		assert.equal(await sheet.locator('[data-publish-sentence]').innerText(), 'Anyone with the link can read it. No one is emailed.');
		await sheet.getByRole('button', { name: 'Publish' }).click();
		await page.locator('.toast', { hasText: 'Document published.' }).waitFor();
		assert.equal(await page.locator('.confirm-ov').count(), 0, 'nothing to confirm: no one is emailed');
		assert.equal((await sentTo(quiet)).length, 0, 'unticked: nothing sent');
		const quietId = (await db()`select id from school_documents where title = ${quiet}`)[0].id;
		const anon = await browser.newContext();
		assert.equal((await anon.request.get(`${base}/documents/file/${quietId}`, { maxRedirects: 0 })).status(), 200, 'and it opens without sign-in');
		await anon.close();

		// Staff only, box ticked: the confirm says how many; exactly that many are sent (dev mailer, not Resend).
		await visit(page, '/admin/documents?sheet=upload');
		const sheet2 = page.locator('.ssheet:visible');
		const loud = `Staff notice ${Date.now()}`;
		await sheet2.locator('input[type=file]').setInputFiles({ name: 'notice.pdf', mimeType: 'application/pdf', buffer: pdf });
		await sheet2.locator('input[name="title"]').fill(loud);
		await sheet2.locator('.chip', { hasText: 'Staff only' }).click();
		await sheet2.locator('[data-mail-box]').check();
		assert.equal(await sheet2.locator('[data-publish-sentence]').innerText(), `Teachers and admins can read it after signing in. ${staffCount} staff will be emailed.`);
		await sheet2.getByRole('button', { name: 'Publish' }).click();
		const ask2 = page.locator('.confirm-ov .dlg');
		assert.equal(await ask2.locator('#confirm-q').innerText(), `Teachers and admins can read it after signing in. ${staffCount} staff will be emailed.`);
		await ask2.getByRole('button', { name: 'Publish and email' }).click();
		await page.locator('.toast', { hasText: `Document published. Emailed ${staffCount} staff.` }).waitFor();
		const sent = await sentTo(loud);
		assert.equal(sent.length, staffCount, 'one email per staff person');
		assert.equal(new Set(sent.map((row) => row.recipient)).size, sent.length);
		assert.ok(sent.every((row) => !row.delivered && row.reason === 'dev-local'), 'logged by the local mailer, never sent through Resend');
		assert.ok(!sent.some((row) => row.recipient === seed.ada.email), 'no family gets a Staff only email');
		await context.close();
	}

	// 6. Written documents: the publish confirm has the same box, off by default; Public opens to readers on publish.
	{
		const { context, page } = await open('office');
		await visit(page, `/staff/documents/${seed.publicDraftDoc}?confirm=publish`);
		const dialog = page.locator('.dlg:visible', { hasText: 'Publish' }).first();
		await dialog.waitFor();
		assert.equal(await dialog.locator('[data-publish-sentence]').innerText(), 'Anyone with the link can read it. No one is emailed.');
		const box = dialog.locator('[data-mail-box]');
		assert.equal(await box.isChecked(), false);
		assert.equal(await dialog.locator('[data-mail-label]').innerText(), 'Email families that it’s available');
		const count = (await dialog.locator('[data-mail-count]').innerText()).match(/^Would email (.+)\.$/)[1];
		await box.check();
		assert.equal(await dialog.locator('[data-publish-sentence]').innerText(), `Anyone with the link can read it. ${count.replace(/^./, (c) => c.toUpperCase())} will be emailed.`);
		await box.uncheck();
		assert.equal(await dialog.locator('[data-publish-sentence]').innerText(), 'Anyone with the link can read it. No one is emailed.');
		await shot(page, 'publish-confirm-1440');
		await dialog.getByRole('button', { name: 'Publish' }).click();
		await page.locator('.toast', { hasText: 'Published.' }).waitFor();
		const title = (await db()`select title from documents where slug = ${seed.publicDraftDoc}`)[0].title;
		assert.equal((await sentTo(title)).length, 0, 'unticked: nothing sent');
		const anon = await browser.newContext();
		assert.equal((await anon.request.get(`${base}/documents/${seed.publicDraftDoc}`, { maxRedirects: 0 })).status(), 200, 'published Public: open without sign-in');
		await anon.close();

		// Staff only, ticked: "Email staff", exactly the staff, through the local mailer.
		await visit(page, `/staff/documents/${seed.staffMailDraft}?confirm=publish`);
		const dialog2 = page.locator('.dlg:visible', { hasText: 'Publish' }).first();
		await dialog2.waitFor();
		assert.equal(await dialog2.locator('[data-mail-label]').innerText(), 'Email staff that it’s available');
		const staffCount = await staffPeople();
		assert.equal(await dialog2.locator('[data-mail-count]').innerText(), `Would email ${staffCount} staff.`);
		await dialog2.locator('[data-mail-box]').check();
		assert.equal(await dialog2.locator('[data-publish-sentence]').innerText(), `Teachers and admins can read it after signing in. ${staffCount} staff will be emailed.`);
		await dialog2.getByRole('button', { name: 'Publish' }).click();
		await page.locator('.toast', { hasText: `Emailed ${staffCount} staff.` }).waitFor();
		const memo = (await db()`select title from documents where slug = ${seed.staffMailDraft}`)[0].title;
		const sent = await sentTo(memo);
		assert.equal(sent.length, staffCount);
		assert.ok(sent.every((row) => row.reason === 'dev-local'));

		// Changing who can see it is a standing property: it emails no one.
		const before = (await db()`select count(*)::int as n from email_log`)[0].n;
		await visit(page, `/staff/documents/${seed.staffMailDraft}?confirm=visibility`);
		const vis = page.locator('.dlg:visible', { hasText: 'Who can see' }).first();
		await vis.waitFor();
		assert.ok(await vis.getByText('Admins always see everything.').isVisible());
		assert.deepEqual(await vis.locator('.chip').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim())), ['Public', 'Families and staff', 'Staff only']);
		await vis.locator('.chip', { hasText: 'Families and staff' }).click();
		await vis.getByRole('button', { name: 'Save' }).click();
		await page.locator('.toast', { hasText: 'No one is emailed.' }).waitFor();
		assert.equal((await db()`select audience from documents where slug = ${seed.staffMailDraft}`)[0].audience, 'families');
		assert.equal((await db()`select count(*)::int as n from email_log`)[0].n, before, 'no email from a visibility change');
		await context.close();
	}

	// 7. Admin › Documents uses the same words.
	{
		const { context, page } = await open('office');
		await visit(page, '/admin/documents');
		assert.match(await page.locator(`.shell-d tr[data-href="/staff/documents/${seed.publicHandbook}"]`).innerText(), /Page[\s\S]*Public[\s\S]*Published/i);
		assert.match(await page.locator(`.shell-d tr[data-row="${seed.publicFile}"]`).innerText(), /PDF[\s\S]*Calendars[\s\S]*Public/i);
		assert.match(await page.locator(`.shell-d tr[data-row="${seed.staffFile}"]`).innerText(), /Staff only/);
		await context.close();
	}

	assert.deepEqual(errors, [], 'no page errors');
	console.log('documents visibility: ok');
} finally {
	await browser.close();
	await db().end?.();
}

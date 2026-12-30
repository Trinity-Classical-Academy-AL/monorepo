// Comment cards on a document draft (components/pages/docs/CommentRail.astro, scripts/doc-review.ts):
// - your own comments and replies have a quiet ⋯ menu: Edit in place (then "(edited)"), Delete with a one-line confirm;
// - someone else's comments have no menu, and the server refuses a forged edit or delete;
// - a thread whose words were edited away keeps its original quote, says "In: <heading>" and jumps there;
// - a long URL wraps inside its card, on a wide screen and on a phone.
// It runs against a dev server on a scratch document it creates and deletes.
//   DATABASE_URL=postgres://… PORTAL_E2E_URL=http://127.0.0.1:3511 node tests/e2e/doc-comments-ux.playwright.mjs
// Sign-in is the dev server's /dev/login (local dev only; the staff account is staff@example.com, admin admin@example.com).
// PLAYWRIGHT_MODULE points at playwright when it isn't installed here. ONLY=<words>[|<words>…] runs matching scenarios.
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createDoc, addDocComment, db, docsReady } = await import('@tca/school');

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:3511';
const only = process.env.ONLY;
const sql = db();
await docsReady();

const LONG_URL = 'https://docs.google.com/document/d/11N88Io1xQzP4rWmVb7KdYcT2sLfHgJ9uEoA3nB6vCxZ/edit?tab=t.0#heading=h.birthdaysandcelebrationsforthewholeclass';
const BODY = [
	'# 1. Attendance Policy', '', 'Students should arrive by 7:55 am each day.', '',
	'## Tardies', '', 'A student who arrives after 8:00 am is tardy and checks in at the office.', '',
	...Array.from({ length: 30 }, (_, i) => `Filler paragraph ${i + 1} so the page scrolls between sections.`).flatMap((line) => [line, '']),
	'# 2. Birthdays', '', 'Families may send a small treat for the class.', '',
	'# 3. Uniform', '', 'Navy pants and a white collared shirt.', '',
	...Array.from({ length: 30 }, (_, i) => `Closing paragraph ${i + 1} so every heading can scroll to the top.`).flatMap((line) => [line, '']),
].join('\n');

const doc = await createDoc({ title: `Comments UX ${Date.now()}`, audience: 'staff', by: 'e2e@example.com' });
assert.ok(doc.ok, 'scratch document');
const url = `${base}/staff/documents/${doc.slug}`;
const setBody = (markdown) => sql`update document_versions set body_markdown = ${markdown} where id = ${doc.versionId}`;
await setBody(BODY);
const STAFF = { name: 'Claire Bennett', email: 'staff@example.com' };
const ADMIN = { name: 'Morgan Ellis', email: 'admin@example.com' };
const comment = async (input) => { const made = await addDocComment({ versionId: doc.versionId, ...input }); assert.ok(made.ok, made.error); return made.id; };

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
const errors = [];
const results = [];

async function signedIn(role, viewport = { width: 1440, height: 900 }, options = {}) {
	const context = await browser.newContext({ viewport, ...options });
	const response = await context.request.post(`${base}/dev/login`, { form: { role }, headers: { origin: base }, maxRedirects: 0 });
	assert.ok(response.status() < 400, `${role} signs in`);
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	page.on('pageerror', (error) => errors.push(`${role}: ${error.message}`));
	page.on('console', (message) => { if (message.type() === 'error' && !/Outdated Optimize Dep/.test(message.text())) errors.push(`${role} console: ${message.text().slice(0, 200)}`); });
	return { context, page };
}

/** The page, its comments bound. `shell`: .shell-d (desktop) or .shell-m (phone). */
async function load(page, query = '', shell = '.shell-d') {
	await page.goto(`${url}${query}`);
	await page.waitForFunction((s) => document.querySelector(`${s} .de-page`)?.editor && document.querySelector(`${s} [data-sd-root]`)?.dataset.sdBound, shell, { timeout: 20000 });
	await page.waitForTimeout(150);
}
const card = (page, id, shell = '.shell-d') => page.locator(`${shell} [data-sd-thread="${id}"]`);
const item = (page, id, shell = '.shell-d') => page.locator(`${shell} [data-sd-c="${id}"]`);

async function scenario(name, fn) {
	if (only && !only.split('|').some((part) => name.includes(part))) return;
	try {
		await fn();
		results.push([name, 'ok']);
		console.log(`ok    ${name}`);
	} catch (error) {
		results.push([name, error.message]);
		console.log(`FAIL  ${name}\n      ${error.message.split('\n').join('\n      ')}`);
	}
}

const staff = await signedIn('staff');
const page = staff.page;

try {
	await scenario('edit your own comment from its ⋯ menu; it then says (edited)', async () => {
		const id = await comment({ body: 'Should this be 7:50?', quote: 'arrive by 7:55 am', author: STAFF });
		await load(page);
		const menu = item(page, id).locator('[data-sd-cmenu]');
		await menu.locator('summary').click();
		await page.locator('.shell-d [data-sd-cmenu][open] [data-sd-edit]').waitFor();
		await item(page, id).locator('[data-sd-edit]').click();
		assert.equal(await menu.evaluate((node) => node.open), false, 'choosing an item closes the menu');
		const box = item(page, id).locator('[data-sd-editform] textarea');
		assert.ok(await box.isVisible(), 'the text becomes a box');
		assert.equal(await box.evaluate((node) => node === document.activeElement), true, 'focused');
		assert.equal(await item(page, id).locator('.sd-c-b').isVisible(), false, 'in place of the text');
		// Cancel puts it back untouched.
		await box.fill('Never mind');
		await item(page, id).locator('[data-sd-edit-cancel]').click();
		assert.equal(await box.isVisible(), false);
		assert.equal(await item(page, id).locator('.sd-c-b').textContent(), 'Should this be 7:50?');
		// Escape cancels too.
		await menu.locator('summary').click();
		await item(page, id).locator('[data-sd-edit]').click();
		await page.keyboard.press('Escape');
		assert.equal(await box.isVisible(), false, 'Escape cancels');
		// Save.
		await menu.locator('summary').click();
		await item(page, id).locator('[data-sd-edit]').click();
		await box.fill('Should this be 7:50 instead?');
		await Promise.all([page.waitForURL(/edited=1/), item(page, id).getByRole('button', { name: 'Save' }).click()]);
		await page.waitForFunction((s) => document.querySelector(`${s} [data-sd-root]`)?.dataset.sdBound, '.shell-d');
		assert.equal(await item(page, id).locator('.sd-c-b').textContent(), 'Should this be 7:50 instead?');
		assert.equal((await item(page, id).locator('.sd-edited').textContent()).trim(), '(edited)');
		const [row] = await sql`select body, edited_at from document_comments where id = ${id}`;
		assert.equal(row.body, 'Should this be 7:50 instead?');
		assert.ok(row.edited_at, 'edited_at is stored');
	});

	await scenario('the ⋯ menu: keyboard opens it, Escape and a click outside close it', async () => {
		const id = await comment({ body: 'Keyboard check', quote: 'Navy pants', author: STAFF });
		await load(page);
		const summary = item(page, id).locator('[data-sd-cmenu] summary');
		assert.equal(await summary.getAttribute('aria-label'), 'Comment actions');
		await summary.focus();
		await page.keyboard.press('Enter');
		await page.waitForFunction((cid) => document.querySelector(`.shell-d [data-sd-c="${cid}"] [data-sd-cmenu]`)?.open, id);
		await page.waitForFunction(() => document.activeElement?.textContent === 'Edit', null, { timeout: 2000 }).catch(() => {});
		assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Edit', 'focus goes to the first item');
		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Delete');
		await page.keyboard.press('Escape');
		assert.equal(await item(page, id).locator('[data-sd-cmenu]').evaluate((node) => node.open), false, 'Escape closes it');
		assert.equal(await summary.evaluate((node) => node === document.activeElement), true, 'focus returns to ⋯');
		await summary.click();
		assert.equal(await item(page, id).locator('[data-sd-cmenu]').evaluate((node) => node.open), true);
		await page.mouse.click(5, 5);
		assert.equal(await item(page, id).locator('[data-sd-cmenu]').evaluate((node) => node.open), false, 'a click outside closes it');
	});

	await scenario('delete your own reply (only it), then your own thread (with its replies)', async () => {
		const thread = await comment({ body: 'Thread to delete', quote: 'white collared shirt', author: STAFF });
		const mine = await comment({ parentId: thread, body: 'My reply', author: STAFF });
		const theirs = await comment({ parentId: thread, body: 'Admin reply', author: ADMIN });
		await load(page);
		assert.equal(await item(page, theirs).locator('[data-sd-cmenu]').count(), 0, 'no menu on someone else’s reply');
		await item(page, mine).locator('[data-sd-cmenu] summary').click();
		await item(page, mine).locator('[data-sd-del]').click();
		const confirm = item(page, mine).locator('[data-sd-delform]');
		assert.ok(await confirm.isVisible());
		assert.match(await confirm.textContent(), /Delete this reply\?/);
		await item(page, mine).locator('[data-sd-del-cancel]').click();
		assert.equal(await confirm.isVisible(), false, 'Cancel keeps it');
		await item(page, mine).locator('[data-sd-cmenu] summary').click();
		await item(page, mine).locator('[data-sd-del]').click();
		await Promise.all([page.waitForURL(/deleted=1/), confirm.getByRole('button', { name: 'Delete' }).click()]);
		const left = (await sql`select id from document_comments where id in ${sql([thread, mine, theirs])}`).map((row) => String(row.id)).sort();
		assert.deepEqual(left, [thread, theirs].sort(), 'only my reply went');

		await load(page);
		await item(page, thread).locator('[data-sd-cmenu] summary').click();
		await item(page, thread).locator('[data-sd-del]').click();
		assert.match(await item(page, thread).locator('[data-sd-delform]').textContent(), /Delete this comment and its reply\?/);
		await Promise.all([page.waitForURL(/deleted=1/), item(page, thread).locator('[data-sd-delform]').getByRole('button', { name: 'Delete' }).click()]);
		assert.equal((await sql`select count(*)::int as n from document_comments where id in ${sql([thread, theirs])}`)[0].n, 0, 'the thread and its replies are gone');
		assert.equal(await card(page, thread).count(), 0);
	});

	await scenario('someone else’s comment: no menu, and forged edit/delete posts are refused', async () => {
		const id = await comment({ body: 'Admin’s comment', quote: 'small treat', author: ADMIN });
		await load(page);
		assert.equal(await item(page, id).locator('[data-sd-cmenu]').count(), 0, 'staff see no menu on it');
		const csrf = await page.locator('.shell-d input[name="csrf"]').first().inputValue();
		const post = (form) => page.request.post(url, { form: { version: doc.versionId, id, ...form }, headers: { origin: base }, maxRedirects: 0 });
		const edit = await post({ csrf, action: 'edit-comment', body: 'Hijacked' });
		assert.equal(edit.status(), 403, 'editing another person’s comment is refused');
		const del = await post({ csrf, action: 'delete-comment' });
		assert.equal(del.status(), 403, 'staff can’t delete another person’s comment');
		const noCsrf = await post({ csrf: 'nope', action: 'edit-comment', body: 'Hijacked' });
		assert.ok(noCsrf.status() !== 303, 'no CSRF, no edit');
		const [row] = await sql`select body from document_comments where id = ${id}`;
		assert.equal(row.body, 'Admin’s comment', 'unchanged');
		// An admin may delete it (their own here) and sees Delete on staff comments too, but no Edit.
		const admin = await signedIn('admin');
		const staffsOwn = await comment({ body: 'Staff note', quote: 'checks in at the office', author: STAFF });
		await load(admin.page);
		const theirs = item(admin.page, staffsOwn).locator('[data-sd-cmenu]');
		assert.equal(await theirs.locator('[data-sd-edit]').count(), 0, 'an admin can’t edit staff words');
		assert.equal(await theirs.locator('[data-sd-del]').count(), 1, 'an admin may delete them');
		await admin.context.close();
	});

	await scenario('a passage edited away keeps its quote, says where it was, and jumps there', async () => {
		const id = await comment({ body: 'Is 8:00 right?', quote: 'arrives after 8:00 am is tardy', author: STAFF });
		const resolved = await comment({ body: 'Fine as is', quote: 'small treat for the class', author: STAFF });
		const [row] = await sql`select anchor_heading from document_comments where id = ${id}`;
		assert.equal(row.anchor_heading, 'Tardies', 'stored when made');
		await sql`update document_comments set status = 'resolved' where id = ${resolved}`;
		await setBody(BODY.replace('arrives after 8:00 am is tardy', 'comes in late is tardy').replace('small treat for the class', 'snack'));
		await page.setViewportSize({ width: 1440, height: 700 });
		await load(page, '?filter=all');
		for (const [thread, quote, heading] of [[id, 'arrives after 8:00 am is tardy', 'Tardies'], [resolved, 'small treat for the class', 'Birthdays']]) {
			const box = card(page, thread);
			assert.ok(await box.evaluate((node) => node.classList.contains('loose')), 'unanchored');
			assert.equal(await box.locator('.sd-q').textContent(), quote, 'the original quote, not "Passage not found"');
			assert.ok(await box.locator('.sd-where').isVisible());
			assert.match(await box.locator('.sd-where').textContent(), new RegExp(`Original selection.*In: ${heading}`));
			await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
			await box.locator('.sd-where').click();
			await page.waitForTimeout(900);
			const top = await page.evaluate((text) => [...document.querySelectorAll('.shell-d [data-sd-page] :is(h2,h3)')].find((node) => node.textContent.trim() === text)?.getBoundingClientRect().top, heading);
			assert.ok(top !== undefined && top >= 0 && top < 250, `scrolled to “${heading}” (top ${top})`);
			assert.ok(await box.evaluate((node) => node.classList.contains('on')), 'its card is active');
			const cardTop = await box.evaluate((node) => node.getBoundingClientRect().top);
			assert.ok(Math.abs(cardTop - top) < 260, `the card sits beside its heading (card ${cardTop}, heading ${top})`);
		}
		await setBody(BODY);
	});

	await scenario('a long URL wraps inside its card, wide and on a phone', async () => {
		const id = await comment({ body: `From the suggestions doc: ${LONG_URL}`, quote: 'Families may send', author: STAFF });
		await page.setViewportSize({ width: 1440, height: 900 });
		await load(page);
		const fits = (on, shell) => on.evaluate(([cid, s]) => {
			const node = document.querySelector(`${s} [data-sd-thread="${cid}"]`);
			const rail = node.closest('[data-sd-rail]');
			return { card: [node.scrollWidth, node.clientWidth], body: [...node.querySelectorAll('.sd-c-b,.sd-q')].map((el) => [el.scrollWidth, el.clientWidth]), rail: [rail.scrollWidth, rail.clientWidth], right: node.getBoundingClientRect().right, vw: innerWidth };
		}, [id, shell]);
		const check = (m, label) => {
			assert.ok(m.card[0] <= m.card[1], `${label}: card ${m.card}`);
			for (const [scroll, client] of m.body) assert.ok(scroll <= client, `${label}: text ${scroll} > ${client}`);
			assert.ok(m.rail[0] <= m.rail[1], `${label}: rail ${m.rail}`);
			assert.ok(m.right <= m.vw, `${label}: card inside the window`);
		};
		check(await fits(page, '.shell-d'), 'desktop');
		const phone = await signedIn('staff', { width: 390, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
		await load(phone.page, '', '.shell-m');
		// (dispatched: the dev server's own Dev roles menu sits over the Comments button's corner)
		await phone.page.locator('.shell-m [data-sd-rail-open]').dispatchEvent('click');
		await phone.page.waitForTimeout(300);
		check(await fits(phone.page, '.shell-m'), 'phone');
		await phone.context.close();
	});
} finally {
	await staff.context.close();
	await browser.close();
	await sql`delete from documents where id = ${doc.id}`;
	await sql.end({ timeout: 2 });
}

if (errors.length) console.log(`page errors:\n  ${errors.join('\n  ')}`);
const failed = results.filter(([, outcome]) => outcome !== 'ok');
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length || errors.length) process.exitCode = 1;

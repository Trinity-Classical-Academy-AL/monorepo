// The feedback button in a real browser: open, type, speak, send with a picture, survive navigation, and
// stay out of the way of sheets. Run against a portal on a disposable database (PORTAL_E2E_URL,
// DATABASE_URL and FAMILY_SESSION_SECRET shared with it). Set SHOTS to a folder to keep the pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { db, dbReady, getFamily, getPortalFeedbackScreenshot, issueFamilySession, listPortalFeedback } from '@tca/school';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(process.env.DATABASE_URL).hostname), 'a local database only');
await dbReady();
const sql = db(), id = randomUUID(), email = `fb-e2e-${id}@example.com`;
await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, 'Fake Admin', ${email}, '', '', ${['prospect']})`;
await getFamily(id);
await sql`update family_emails set roles = ${['admin', 'super_admin', 'staff']}, verified_at = now() where email = ${email}`;
const cookie = { name: 'tca_family_session', value: issueFamilySession(id, email), url: base };

const browser = await chromium.launch();
const marker = `e2e-${id}`;
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
const saved = async (note) => (await listPortalFeedback({ limit: 200 })).find((item) => item.message.includes(`${marker} ${note}`));
async function openPage(path, { mobile = false, signedIn = false, init } = {}) {
	const context = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 800 } });
	if (signedIn) await context.addCookies([cookie]);
	if (init) await context.addInitScript(init);
	context.setDefaultTimeout(10_000);
	const page = await context.newPage();
	page.scripts = [];
	page.on('request', (request) => { if (request.resourceType() === 'script') page.scripts.push(request.url()); });
	await page.goto(base + path, { waitUntil: 'networkidle' });
	return page;
}
async function send(page, note) {
	await page.locator('[data-feedback-message]').fill(`${marker} ${note}`);
	const answer = page.waitForResponse((response) => response.url().endsWith('/api/feedback'));
	await page.locator('[data-feedback-send]').click();
	const response = await answer;
	assert.equal(response.status(), 201);
	await page.locator('[data-feedback-thanks]').waitFor();
	const item = await saved(note);
	if (process.env.SHOTS && item.screenshotStatus === 'captured') writeFileSync(join(process.env.SHOTS, `captured-${note}.jpg`), (await getPortalFeedbackScreenshot(item.id)).data);
	return item;
}
/** The picture's average colour over a CSS-pixel box, to see what was or wasn't drawn there. */
async function colourAt(page, item, box) {
	const { data, mime } = await getPortalFeedbackScreenshot(item.id);
	return page.evaluate(async ([url, { x, y, width, height }]) => {
		const image = new Image(); image.src = url; await image.decode();
		const ratio = image.width / innerWidth, canvas = document.createElement('canvas');
		canvas.width = image.width; canvas.height = image.height;
		const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
		const { data: pixels } = context.getImageData(x * ratio, y * ratio, Math.max(1, width * ratio), Math.max(1, height * ratio));
		const sum = [0, 0, 0]; for (let i = 0; i < pixels.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += pixels[i + c];
		return sum.map((total) => Math.round(total / (pixels.length / 4)));
	}, [`data:${mime};base64,${data.toString('base64')}`, box]);
}

try {
	for (const mobile of [false, true]) {
		const size = mobile ? 'phone' : 'desktop';
		// Signed out, on the sign-in page.
		const auth = await openPage('/', { mobile });
		await shot(auth, `${size}-signin`);
		const before = auth.scripts.length;
		await auth.locator('[data-feedback-toggle]').click();
		assert.equal(await auth.evaluate(() => document.activeElement?.id), 'fb-message', 'the note is focused');
		await auth.waitForFunction((count) => performance.getEntriesByType('resource').filter((entry) => entry.initiatorType === 'script' || /\.js/.test(entry.name)).length > count, 0);
		await auth.waitForTimeout(300);
		assert.ok(auth.scripts.length > before, 'the drawing code loads only once the panel opens');
		await shot(auth, `${size}-signin-open`);
		await auth.keyboard.press('Escape');
		assert.equal(await auth.locator('[data-feedback-panel]').isHidden(), true, 'Escape closes');
		assert.equal(await auth.evaluate(() => document.activeElement?.hasAttribute('data-feedback-toggle')), true, 'and focus goes back');
		await auth.locator('[data-feedback-toggle]').click();
		await auth.locator('[data-feedback-send]').click();
		assert.match(await auth.locator('[data-feedback-status]').textContent(), /first/, 'an empty note is not sent');
		const out = await send(auth, `${size}-signed-out`);
		assert.deepEqual([out.familyId, out.submitterEmail, out.submitterRoles, out.screenshotStatus], [null, '', [], 'captured'], out.screenshotError);
		assert.ok(out.screenshotBytes > 5000 && out.screenshotBytes < 1.5 * 1024 * 1024, `size ${out.screenshotBytes}`);

		// Signed in: the panel and its note outlive a client navigation, and nothing doubles up.
		const page = await openPage('/admin/families', { mobile, signedIn: true });
		await shot(page, `${size}-families`);
		await page.locator('[data-feedback-toggle]').click();
		await page.locator('[data-feedback-message]').fill('half a note');
		await shot(page, `${size}-families-open`);
		for (const path of ['/admin/calendar', '/admin/families']) {
			await page.evaluate((to) => { const link = document.createElement('a'); link.href = to; document.body.append(link); link.click(); }, path);
			await page.waitForURL(`**${path}`);
			await page.waitForTimeout(400);
		}
		assert.equal(await page.locator('[data-feedback]').count(), 1);
		assert.equal(await page.locator('[data-feedback-message]').inputValue(), 'half a note');
		await page.evaluate(() => { setTimeout(() => { throw new Error('boom password=hunter2'); }); return fetch('/no-such-page?token=hunter2').then(() => new Promise((done) => setTimeout(done, 50))); });
		const button = await page.locator('[data-feedback-toggle]').boundingBox();
		const mine = await send(page, `${size}-families`);
		assert.equal((await listPortalFeedback({ limit: 200 })).filter((item) => item.message === mine.message).length, 1, 'sent once');
		assert.deepEqual([mine.familyId, mine.submitterEmail, mine.pagePath, mine.screenshotStatus], [id, email, '/admin/families', 'captured'], mine.screenshotError);
		assert.ok(mine.submitterRoles.includes('admin'));
		assert.equal(mine.metadata.recentErrors.length, 1, JSON.stringify(mine.metadata.recentErrors));
		assert.match(mine.metadata.recentErrors[0].message, /boom/);
		assert.deepEqual(mine.metadata.failedRequests.map((item) => [item.method, new URL(item.url).pathname + new URL(item.url).search, item.status]), [['GET', '/no-such-page', 404]]);
		assert.doesNotMatch(JSON.stringify(mine.metadata), /hunter2/);
		const colour = await colourAt(page, mine, { x: button.x + 12, y: button.y + 8, width: 6, height: button.height - 16 });
		assert.ok(colour.every((channel) => channel > 200), `the button is not in the picture (${colour})`);

		// A sheet covers the button; Escape there closes the sheet.
		await page.locator('[data-feedback-close]:visible').last().click();
		await page.goto(`${base}/admin/forms?sheet=form`, { waitUntil: 'networkidle' });
		await page.locator('.ov:visible').first().waitFor();
		await shot(page, `${size}-sheet`);
		const covered = await page.evaluate(() => { const box = document.querySelector('[data-feedback-toggle]').getBoundingClientRect(); return !!document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('.ov'); });
		assert.equal(covered, true, 'the sheet is above the button');
		await page.context().close(); await auth.context().close();
	}

	// Phones: the button is on a strip of its own at the bottom edge, nothing of the page shows through or
	// under it, and the end of every kind of page (portal, sign-in, plain) scrolls clear of it.
	for (const [path, signedIn] of [['/admin/documents', true], ['/admin/families', true], ['/interview', false], ['/interested', false]]) {
		const page = await openPage(path, { mobile: true, signedIn });
		const look = () => page.evaluate(() => {
			const strip = document.querySelector('.fb'), box = document.querySelector('[data-feedback-toggle]').getBoundingClientRect(), top = box.top - 6;
			const ends = [...document.querySelectorAll('main *, .mauth-main *, .si *')].filter((node) => node.matches('a, button, input, select, textarea, td, p') && node.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !node.closest('[data-scope]:not(button), .selbar') && node.getBoundingClientRect().height > 1).map((node) => node.getBoundingClientRect().bottom);
			const across = [4, innerWidth / 3, innerWidth / 2, innerWidth - 4].flatMap((x) => [top + 2, innerHeight - 2].map((y) => document.elementFromPoint(x, y)));
			return { size: [box.width, box.height], shown: box.bottom <= innerHeight && box.top > 0, own: across.every((node) => strip.contains(node)), top, last: Math.max(...ends), label: document.querySelector('[data-feedback-toggle]').getAttribute('aria-label') };
		});
		const start = await look();
		assert.ok(start.shown && start.own, `${path}: a strip of its own when the page opens ${JSON.stringify(start)}`);
		assert.deepEqual([...start.size, start.label], [44, 44, 'Feedback']);
		const length = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
		if (length > 200) {
			await page.evaluate(() => scrollTo(0, 90));
			await page.waitForFunction(() => document.querySelector('[data-feedback-toggle]').getBoundingClientRect().top >= innerHeight);
			await page.evaluate(() => scrollTo(0, 40));
			await page.waitForFunction(() => document.querySelector('[data-feedback-toggle]').getBoundingClientRect().bottom <= innerHeight);
		}
		await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
		await page.waitForTimeout(300);
		const end = await look();
		assert.ok(end.shown && end.own, `${path}: back at the end of the page`);
		assert.ok(end.last <= end.top, `${path}: the last content is clear of it (${end.last} <= ${end.top})`);
		await shot(page, `phone-end${path.replace(/\W/g, '-')}`);
		if (path === '/admin/families') {
			await page.locator('.shell-m .selbox input').last().check();
			await page.waitForTimeout(350);
			const [bar, button] = [await page.locator('.shell-m .selbar').boundingBox(), await page.locator('[data-feedback-toggle]').boundingBox()];
			assert.ok(bar.y + bar.height <= button.y, 'the selection bar sits above the button');
		}
		await page.context().close();
	}

	// Admin → Feedback: linked, enlarged, filtered and moved along, on both sizes.
	for (const mobile of [false, true]) {
		const [item] = (await listPortalFeedback({ limit: 200 })).filter((entry) => entry.message.includes(marker) && entry.screenshotStatus === 'captured' && entry.status === 'new').slice(-1);
		const page = await openPage(`/admin/feedback?id=${item.id}`, { mobile, signedIn: true });
		const card = page.locator(`[data-report="${item.id}"]:visible`);
		assert.match(await card.getAttribute('class'), /is-linked/);
		await page.waitForFunction((target) => { const node = [...document.querySelectorAll(`[data-report="${target}"]`)].find((copy) => copy.getClientRects().length); const box = node.getBoundingClientRect(); return box.top >= -1 && box.top < innerHeight; }, item.id);
		await card.locator('[data-shot-open]').click();
		await page.waitForFunction(() => document.querySelector('dialog[data-shot-viewer][open] img')?.naturalWidth > 0);
		await page.keyboard.press('Escape');
		assert.equal(await page.locator('dialog[data-shot-viewer][open]').count(), 0);
		await card.locator('button[aria-label="Status"]').click();
		await page.getByRole('option', { name: 'Needs review' }).locator('visible=true').click();
		await page.locator('.toast', { hasText: 'Status saved.' }).waitFor();
		assert.equal((await listPortalFeedback({ status: 'needs_review', limit: 200 })).some((entry) => entry.id === item.id), true);
		await card.locator('.badge', { hasText: 'Needs review' }).waitFor();
		await page.goto(`${base}/admin/feedback?status=needs_review`, { waitUntil: 'networkidle' });
		assert.equal(await card.count(), 1);
		await page.goto(`${base}/admin/feedback?status=wont_fix#feedback-${item.id}`, { waitUntil: 'networkidle' });
		assert.equal(await card.count(), 0, 'filtered out');
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing runs off the side');
		await page.context().close();
	}

	// Passwords never reach the picture, hidden or shown.
	for (const type of ['password', 'text']) {
		const page = await openPage('/');
		const box = { x: 100, y: 100, width: 300, height: 40 };
		await page.evaluate(([kind, { x, y, width, height }]) => {
			const field = document.createElement('input');
			field.type = kind; field.name = 'password'; field.value = '████████████████████████';
			field.style.cssText = `position:fixed;z-index:30;left:${x}px;top:${y}px;width:${width}px;height:${height}px;padding:0;border:0;background:#fff;color:#000;font:40px/40px monospace`;
			document.body.append(field);
		}, [type, box]);
		await page.locator('[data-feedback-toggle]').click();
		const item = await send(page, `secret-${type}`);
		const colour = await colourAt(page, item, { x: 100, y: 102, width: 300, height: 10 });
		assert.ok(colour.every((channel) => channel > 230), `the ${type} field is blanked (${colour})`);
		assert.equal(await page.locator('input[name="password"]').last().inputValue(), '████████████████████████', 'the page itself is untouched');
		await page.context().close();
	}

	// Drawing fails: the note still goes.
	const broken = await openPage('/', { init: () => { HTMLCanvasElement.prototype.toDataURL = () => { throw new Error('canvas refused'); }; } });
	await broken.locator('[data-feedback-toggle]').click();
	const without = await send(broken, 'no-picture');
	assert.deepEqual([without.screenshotStatus, without.screenshotError], ['failed', 'canvas refused']);
	await broken.context().close();

	// No speech support: no microphone. With it: words land in the note and are kept apart too.
	const silent = await openPage('/', { init: () => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; } });
	await silent.locator('[data-feedback-toggle]').click();
	assert.equal(await silent.locator('[data-feedback-mic]').isHidden(), true);
	await silent.context().close();
	const spoken = await openPage('/', { init: () => {
		class Fake { start() { setTimeout(() => this.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'and it is slow' } }] }), 50); } stop() { this.onend?.(); } abort() {} }
		window.SpeechRecognition = window.webkitSpeechRecognition = Fake;
	} });
	await spoken.locator('[data-feedback-toggle]').click();
	await spoken.locator('[data-feedback-message]').fill(`${marker} spoken`);
	await spoken.locator('[data-feedback-mic]').click();
	await spoken.waitForFunction(() => document.querySelector('[data-feedback-message]').value.endsWith('spoken and it is slow'));
	assert.equal(await spoken.locator('[data-feedback-mic]').getAttribute('aria-pressed'), 'true');
	await shot(spoken, 'desktop-listening');
	await spoken.locator('[data-feedback-send]').click();
	await spoken.locator('[data-feedback-thanks]').waitFor();
	assert.equal((await saved('spoken')).voiceTranscript, 'and it is slow');
	console.log('Feedback button: all checks passed.');
} finally {
	await browser.close();
	await sql`delete from email_log where template = 'feedback.new' and body_text like ${`%${marker}%`}`;
	await sql`delete from portal_feedback where message like ${`%${marker}%`}`;
	await sql`delete from family_emails where family_id = ${id}`;
	await sql`delete from families where id = ${id}`;
	await sql.end({ timeout: 1 });
}

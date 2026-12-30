// Classes: the placement Board and the year lifecycle, through real clicks.
// Planning: drag and "Move to…" save at once and log nothing; Remove for a withdrawn student;
// soft capacity. Make official shows warnings, then every change asks for an effective date
// (Cancel puts the card back) and is logged; the server refuses a change without one.
// Back to planning only before attendance. Teachers never see a Planning year's classes.
// Desktop and phone; CLASSES_SHOTS=<dir> also saves screenshots for review. Sends no email.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const shots = process.env.CLASSES_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { db, dbReady, schoolYearOf, shiftSchoolYear, chicagoToday } = await import('@tca/school');
await dbReady();

const current = schoolYearOf();
const year = shiftSchoolYear(current, 1);
const stamp = Date.now();
const fam = randomUUID();
const names = ['Ava Stone', 'Ben Hart', 'Cora Lane', 'Dax Reed', 'Eli Moss', 'Fay Penn', 'Gus Ward', 'Hope Vale'];
const kids = Object.fromEntries(names.map((name) => [name.split(' ')[0], randomUUID()]));
const [grouping] = await db()`select id, name from class_groupings order by position, created_at limit 1`;
const A = randomUUID(), B = randomUUID();
const emailsBefore = Number((await db()`select count(*)::int as n from email_log`)[0].n);

await db()`insert into families (id, name, email, phone, password_hash, roles) values (${fam}, 'Placement Family', ${`place-${stamp}@example.com`}, '', '', ${['guardian']})`;
for (const [index, name] of names.entries()) await db()`insert into children (id, family_id, kind, name, grade, position) values (${kids[name.split(' ')[0]]}, ${fam}, 'student', ${name}, ${String(1 + (index % 3))}, ${index})`;
const enroll = (kid, status) => db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kid}, ${year}, '2', ${status})`;
for (const name of ['Ava', 'Ben', 'Cora', 'Dax', 'Eli']) await enroll(kids[name], 'enrolled');
await enroll(kids.Fay, 'pending');
await enroll(kids.Gus, 'waitlisted');
await enroll(kids.Hope, 'withdrawn');
await db()`insert into school_years (school_year, status, primary_grouping_id) values (${year}, 'planning', ${grouping.id}) on conflict (school_year) do update set status = 'planning', made_official_at = null, made_official_by = ''`;
await db()`insert into classes (id, school_year, name, grade, kind, teacher_email, grouping_id, capacity, description, position)
	values (${A}, ${year}, 'Primary A', '', 'homeroom', ${seed.teacherParent.email}, ${grouping.id}, 3, 'Budding readers', 0),
	       (${B}, ${year}, 'Primary B', '', 'homeroom', '', ${grouping.id}, 10, '', 1)`;
for (const name of ['Ava', 'Ben', 'Cora', 'Hope']) await db()`insert into class_students (class_id, child_id) values (${A}, ${kids[name]})`;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox'] });
const errors = [];
async function open(who, { width = 1440, height = 900 } = {}) {
	const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 760, isMobile: width < 760 });
	await context.addCookies([{ name: 'tca_family_session', value: seed.cookies[who], url: base }]);
	const page = await context.newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', (error) => errors.push(`${who}: ${error.message}`));
	await page.addInitScript(() => { window.__loads = 0; document.addEventListener('astro:page-load', () => { window.__loads += 1; }); });
	return { context, page };
}
const hydrated = (page) => page.waitForFunction(() => [...document.querySelectorAll('astro-island')].every((island) => !island.hasAttribute('ssr')
	&& (!island.firstElementChild || Object.keys(island.firstElementChild).some((key) => key.startsWith('__reactFiber')))));
async function visit(page, path) { await page.goto(base + path, { waitUntil: 'networkidle' }); await hydrated(page); }
/** Wait for the next client-side page load (a save re-renders the page). */
async function nextLoad(page, action) {
	const before = await page.evaluate(() => window.__loads);
	await action();
	await page.waitForFunction((n) => window.__loads > n, before);
	await hydrated(page);
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const currentTab = (page, text) => page.locator('.ptabs a[aria-current="page"]', { hasText: text }).filter({ visible: true });
const board = (page) => page.locator('[data-cls-board]').filter({ visible: true });
const column = (page, id) => board(page).locator(`[data-col="${id}"]`);
const card = (page, name) => board(page).locator('.cls-card', { hasText: name });
const placedIn = async (kid) => (await db()`select cs.class_id from class_students cs join classes c on c.id = cs.class_id where cs.child_id = ${kid} and c.school_year = ${year}`).map((row) => String(row.class_id));
const events = async () => db()`select child_id, from_class_id, to_class_id, effective_on::text, reason, actor_email from class_roster_events where school_year = ${year} order by created_at`;
async function noOverflow(page, note) {
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
	assert.ok(overflow <= 1, `${note}: page scrolls sideways by ${overflow}px`);
}
const yearPath = `/admin/classes?year=${encodeURIComponent(year)}`;
const [savedCurrent] = await db()`select * from school_years where school_year = ${current}`;
const draft = randomUUID();

try {
	// ---- Planning board, desktop.
	{
		const { context, page } = await open('office');
		await visit(page, yearPath);
		await currentTab(page, `${year} · Planning`).waitFor();
		assert.match(await page.locator('.cls-year').filter({ visible: true }).innerText(), /Draft:\s*not visible to teachers or families/);
		await page.getByRole('link', { name: 'Make official' }).filter({ visible: true }).waitFor();
		const attendance = page.locator('.cls-att').filter({ visible: true });
		assert.match(await attendance.innerText(), new RegExp(`Attendance taken by[\\s\\S]*homeroom for ${year}: daily attendance and absence emails`));
		// Unplaced: enrolled and pending (with a chip); waitlisted hidden.
		const unplaced = column(page, '');
		for (const name of ['Dax Reed', 'Eli Moss', 'Fay Penn']) await unplaced.locator('.cls-card', { hasText: name }).waitFor();
		assert.equal(await unplaced.locator('.cls-card', { hasText: 'Gus Ward' }).count(), 0, 'waitlisted students are not offered');
		await unplaced.locator('.cls-card', { hasText: 'Fay Penn' }).locator('.badge', { hasText: 'Pending' }).waitFor();
		// Soft capacity: 4 of 3, flagged, nothing blocked. Description and teacher in the header.
		const countA = column(page, A).locator('[data-count]');
		assert.equal((await countA.innerText()).trim(), '4/3', await column(page, A).innerText());
		assert.ok(await countA.evaluate((node) => node.classList.contains('over')), 'over capacity is flagged');
		assert.match(await column(page, A).locator('.cls-col-s').innerText(), /Budding readers · Tess Park/);
		assert.match(await column(page, B).locator('.cls-col-s').innerText(), /No teacher/);
		// Withdrawn but placed: a warning chip and one-click Remove.
		const hope = card(page, 'Hope Vale');
		await hope.locator('.badge', { hasText: 'Withdrawn' }).waitFor();
		await shot(page, 'board-planning-desktop');
		await noOverflow(page, 'board desktop');

		// Drag Dax from Unplaced to Primary B: saved at once, nothing logged.
		await nextLoad(page, () => card(page, 'Dax Reed').dragTo(column(page, B).locator('.board-cards')));
		assert.deepEqual(await placedIn(kids.Dax), [B]);
		await column(page, B).locator('.cls-card', { hasText: 'Dax Reed' }).waitFor();
		// Remove Hope with one click.
		await nextLoad(page, () => hope.locator('[data-remove]').click());
		assert.deepEqual(await placedIn(kids.Hope), []);
		assert.equal((await column(page, A).locator('[data-count]').innerText()).trim(), '3/3');
		// "Move to…" with the mouse and keyboard as well: Ben to Primary B.
		await card(page, 'Ben Hart').focus();
		await page.keyboard.press('Enter');
		const pick = board(page).locator('[data-cls-pick]');
		await pick.getByRole('menuitem', { name: /Primary B/ }).waitFor();
		await shot(page, 'board-move-menu-desktop');
		await nextLoad(page, () => pick.getByRole('menuitem', { name: /Primary B/ }).click());
		assert.deepEqual(await placedIn(kids.Ben), [B]);
		assert.equal((await events()).length, 0, 'a Planning year logs nothing');

		// List view: count/capacity, and the sheet's new fields.
		await visit(page, `${yearPath}&view=list`);
		const table = page.locator('table').filter({ visible: true });
		await table.getByRole('cell', { name: /Primary A/ }).waitFor();
		await shot(page, 'list-planning-desktop');
		await noOverflow(page, 'list desktop');
		await table.getByRole('cell', { name: /Primary A/ }).click();
		const sheet = page.locator('.ssheet').filter({ visible: true });
		await sheet.locator('input[name="capacity"]').waitFor();
		assert.equal(await sheet.locator('input[name="capacity"]').inputValue(), '3');
		assert.equal(await sheet.locator('input[name="description"]').inputValue(), 'Budding readers');
		assert.equal(await sheet.locator('select[name="grouping"]').inputValue(), String(grouping.id));
		await shot(page, 'list-sheet-desktop');
		// Deleting says what can't be deleted (the guard itself is in classes-rollover).
		await sheet.getByRole('button', { name: 'Delete' }).click();
		const ask = page.locator('.confirm-ov').filter({ visible: true });
		assert.match(await ask.innerText(), /assignments or grades can’t be deleted/);
		await ask.getByRole('button', { name: 'Cancel' }).click();

		// ---- Make official: warnings, no block, no email.
		await visit(page, yearPath);
		await nextLoad(page, () => page.getByRole('link', { name: 'Make official' }).filter({ visible: true }).click());
		const official = page.locator('.ssheet').filter({ visible: true });
		for (const key of ['unplaced', 'no-teacher']) await official.locator(`[data-warning="${key}"]`).waitFor();
		assert.match(await official.innerText(), /No one is emailed/);
		await shot(page, 'make-official-desktop');
		await nextLoad(page, () => official.getByRole('button', { name: 'Make official' }).click());
		await currentTab(page, `${year} · Official`).waitFor();
		assert.match(await page.locator('.cls-year').filter({ visible: true }).innerText(), /Changes are logged/);
		const [status] = await db()`select status, made_official_by from school_years where school_year = ${year}`;
		assert.deepEqual([status.status, status.made_official_by], ['official', seed.office.email]);

		// Official: a drag asks for the effective date; Cancel puts the card back.
		await card(page, 'Eli Moss').dragTo(column(page, A).locator('.board-cards'));
		const dialog = page.locator('.cls-confirm').filter({ visible: true });
		await dialog.waitFor();
		assert.equal(await dialog.locator('input[name="effectiveOn"]').inputValue(), chicagoToday());
		await shot(page, 'confirm-official-desktop');
		await dialog.getByRole('button', { name: 'Cancel' }).click();
		await column(page, '').locator('.cls-card', { hasText: 'Eli Moss' }).waitFor();
		assert.deepEqual(await placedIn(kids.Eli), []);
		// Confirm with a date and a reason: placed and logged.
		await card(page, 'Eli Moss').dragTo(column(page, A).locator('.board-cards'));
		await dialog.locator('input[name="effectiveOn"]').fill('2027-08-20');
		await dialog.locator('input[name="reason"]').fill('Reading level');
		await nextLoad(page, () => dialog.getByRole('button', { name: 'Move' }).click());
		assert.deepEqual(await placedIn(kids.Eli), [A]);
		assert.equal((await column(page, A).locator('[data-count]').innerText()).trim(), '3/3');
		const logged = await events();
		assert.equal(logged.length, 1);
		assert.deepEqual([String(logged[0].child_id), logged[0].from_class_id, String(logged[0].to_class_id), logged[0].effective_on, logged[0].reason, logged[0].actor_email], [kids.Eli, null, A, '2027-08-20', 'Reading level', seed.office.email]);

		// The server refuses an Official change without the confirmation, whatever the page does.
		const csrf = await page.locator('form.cls-move input[name="csrf"]').first().inputValue();
		const refused = await page.request.post(base + yearPath, { form: { csrf, action: 'move', child: kids.Ava, to: B, from: A }, maxRedirects: 0 });
		assert.equal(refused.status(), 409);
		assert.match(await refused.text(), /is official: confirm the change with an effective date/);
		assert.deepEqual(await placedIn(kids.Ava), [A]);
		assert.equal((await events()).length, 1);

		// Back to planning: offered while the year has no attendance, gone once it has some.
		await page.getByRole('button', { name: 'Back to planning' }).filter({ visible: true }).waitFor();
		const day = `${year.slice(0, 4)}-09-02`;
		await db()`insert into attendance (child_id, day, status, reported_by) values (${kids.Ava}, ${day}::date, 'present', 'e2e')`;
		await visit(page, yearPath);
		assert.equal(await page.getByRole('button', { name: 'Back to planning' }).filter({ visible: true }).count(), 0);
		assert.match(await page.locator('.cls-att').filter({ visible: true }).innerText(), /Attendance has started/);
		await db()`delete from attendance where child_id = ${kids.Ava} and day = ${day}::date`;
		await visit(page, yearPath);
		await page.getByRole('button', { name: 'Back to planning' }).filter({ visible: true }).click();
		await nextLoad(page, () => page.locator('.confirm-ov').filter({ visible: true }).getByRole('button', { name: 'Back to planning' }).click());
		await currentTab(page, `${year} · Planning`).waitFor();
		await context.close();
	}

	// ---- Phone: tap a student, "Move to…", no sideways scroll.
	{
		const { context, page } = await open('office', { width: 390, height: 844 });
		await visit(page, yearPath);
		await board(page).waitFor();
		await noOverflow(page, 'board phone');
		await shot(page, 'board-planning-phone');
		await card(page, 'Fay Penn').tap();
		const pick = board(page).locator('[data-cls-pick]');
		await pick.getByRole('menuitem', { name: /Primary B/ }).waitFor();
		await shot(page, 'board-move-menu-phone');
		await nextLoad(page, () => pick.getByRole('menuitem', { name: /Primary B/ }).tap());
		assert.deepEqual(await placedIn(kids.Fay), [B]);
		await column(page, B).locator('.cls-card', { hasText: 'Fay Penn' }).waitFor();
		await visit(page, `${yearPath}&view=list`);
		await noOverflow(page, 'list phone');
		await shot(page, 'list-planning-phone');
		await context.close();
	}

	// ---- Teachers never see a Planning year's classes (this year, made Planning for the test).
	{
		await db()`insert into classes (id, school_year, name, grade, kind, teacher_email, grouping_id) values (${draft}, ${current}, ${`Draft class ${stamp}`}, '', 'homeroom', ${seed.teacherParent.email}, ${grouping.id})`;
		await db()`insert into courses (id, class_id, subject, teacher_email, grading, position) values (${randomUUID()}, ${draft}, 'Literature', '', 'letter', 0)`;
		await db()`insert into school_years (school_year, status, primary_grouping_id) values (${current}, 'planning', ${grouping.id}) on conflict (school_year) do update set status = 'planning'`;
		const { context, page } = await open('teacherParent');
		await visit(page, '/staff/classes');
		assert.equal(await page.getByText(`Draft class ${stamp}`).count(), 0, 'a Planning class is hidden from its teacher');
		await db()`update school_years set status = 'official' where school_year = ${current}`;
		await visit(page, '/staff/classes');
		await page.getByText(`Draft class ${stamp}`).first().waitFor();
		await context.close();
	}

	assert.equal(Number((await db()`select count(*)::int as n from email_log`)[0].n), emailsBefore, 'no email was attempted');
	assert.deepEqual(errors, []);
	console.log('classes board: ok');
} finally {
	if (savedCurrent) await db()`update school_years set status = ${savedCurrent.status}, primary_grouping_id = ${savedCurrent.primary_grouping_id} where school_year = ${current}`;
	else await db()`delete from school_years where school_year = ${current}`;
	await db()`delete from classes where id in (${A}, ${B}, ${draft})`;
	await db()`delete from families where id = ${fam}`;
	await db()`delete from school_years where school_year = ${year}`;
	await browser.close();
	await db().end();
}

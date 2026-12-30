// Classes PR 2 through real clicks: "Start planning" copies last year's classes (no students,
// twice is a no-op); Planning hints ("last year: …") and the two add-only helpers; grouping
// management (add, rename, reorder, delete only when unused) and the picker, hidden with one
// grouping in use; the deleteClass guard; the Official roster history (per year and per class);
// the opt-in one-class-per-grade starter; and a teacher refused a Planning course. Desktop and
// phone; CLASSES_SHOTS=<dir> saves screenshots. Sends no email.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const shots = process.env.CLASSES_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const school = await import('@tca/school');
const { db, dbReady, schoolYearOf, shiftSchoolYear } = school;
await dbReady();

const current = schoolYearOf();
const P = shiftSchoolYear(current, 4), T = shiftSchoolYear(current, 5), U = shiftSchoolYear(current, 6), S = shiftSchoolYear(current, 8);
const years = [P, T, U, shiftSchoolYear(current, 7), S];
const stamp = Date.now();
const fam = randomUUID();
const names = ['Ava Stone', 'Ben Hart', 'Cora Lane', 'Dax Reed', 'Eli Moss'];
const kids = Object.fromEntries(names.map((name) => [name.split(' ')[0], randomUUID()]));
const [grouping] = await db()`select id, name from class_groupings order by position, created_at limit 1`;
const groupingCount = Number((await db()`select count(*)::int as n from class_groupings`)[0].n);
const sparrows = randomUUID(), third = randomUUID();
const emailsBefore = Number((await db()`select count(*)::int as n from email_log`)[0].n);
const madeGroupings = [];

await db()`insert into families (id, name, email, phone, password_hash, roles) values (${fam}, 'Rollover Family', ${`roll-${stamp}@example.com`}, '', '', ${['guardian']})`;
for (const [index, name] of names.entries()) await db()`insert into children (id, family_id, kind, name, grade, position) values (${kids[name.split(' ')[0]]}, ${fam}, 'student', ${name}, '3', ${index})`;
// Last year (P), official: two classes with a subject, three students.
await db()`insert into school_years (school_year, status, made_official_at, primary_grouping_id) values (${P}, 'official', now(), ${grouping.id})`;
await db()`insert into classes (id, school_year, name, grade, kind, teacher_email, grouping_id, capacity, description, position)
	values (${sparrows}, ${P}, 'Sparrows', '', 'homeroom', ${seed.teacherParent.email}, ${grouping.id}, 8, 'Readers I', 0),
	       (${third}, ${P}, 'Grade 3', '3', 'homeroom', '', ${grouping.id}, null, '', 1)`;
await db()`insert into courses (id, class_id, subject, teacher_email, grading, weights, position) values (${randomUUID()}, ${sparrows}, 'History', '', 'letter', ${db().json({ Tests: 50, Quizzes: 20, Homework: 20, Projects: 10 })}, 0)`;
for (const [kid, klass] of [['Ava', sparrows], ['Ben', sparrows], ['Cora', third]]) {
	const outcome = await school.placeStudent(kids[kid], klass, { effectiveOn: `${P.slice(0, 4)}-08-20`, reason: kid === 'Cora' ? 'Grade placement' : '', actor: seed.office.email });
	assert.equal(outcome.ok, true, outcome.error);
}
// This year's enrollments (T): three returning, two new.
for (const [kid, grade] of [['Ava', '4'], ['Ben', '4'], ['Cora', '3'], ['Dax', '3'], ['Eli', '5']]) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kids[kid]}, ${T}, ${grade}, 'enrolled')`;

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
async function nextLoad(page, action) {
	const before = await page.evaluate(() => window.__loads);
	await action();
	await page.waitForFunction((n) => window.__loads > n, before);
	await hydrated(page);
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const visible = (locator) => locator.filter({ visible: true });
const board = (page) => visible(page.locator('[data-cls-board]'));
const column = (page, id) => board(page).locator(`[data-col="${id}"]`);
const card = (page, name) => board(page).locator('.cls-card', { hasText: name });
const confirmYes = async (page, name) => nextLoad(page, () => visible(page.locator('.confirm-ov')).getByRole('button', { name }).click());
const picker = (page) => visible(page.locator('.cls-tools [aria-label="Grouping"]'));
const yearPath = (year) => `/admin/classes?year=${encodeURIComponent(year)}`;
const placedIn = async (kid, year) => (await db()`select cs.class_id from class_students cs join classes c on c.id = cs.class_id where cs.child_id = ${kid} and c.school_year = ${year}`).map((row) => String(row.class_id));
const classesIn = (year) => db()`select * from classes where school_year = ${year} order by position, name`;
async function noOverflow(page, note) {
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
	assert.ok(overflow <= 1, `${note}: page scrolls sideways by ${overflow}px`);
}
const [savedCurrent] = await db()`select * from school_years where school_year = ${current}`;
const draft = randomUUID(), draftCourse = randomUUID();

try {
	{
		const { context, page } = await open('office');

		// ---- Start planning: an empty Planning year offers last year's classes.
		await visit(page, yearPath(T));
		const start = visible(page.locator('.cls-start'));
		assert.match(await start.innerText(), new RegExp(`Start planning ${T}[\\s\\S]*Copies 2 classes from ${P}[\\s\\S]*Students aren’t copied`));
		await shot(page, 'start-planning-desktop');
		await noOverflow(page, 'start planning desktop');
		await nextLoad(page, () => start.getByRole('button', { name: `Start planning ${T}` }).click());
		await visible(page.locator('.ptabs a[aria-current="page"]', { hasText: `${T} · Planning` })).waitFor();
		const copied = await classesIn(T);
		assert.deepEqual(copied.map((row) => [row.name, row.description, row.capacity, row.teacher_email, String(row.carried_from)]), [['Sparrows', 'Readers I', 8, seed.teacherParent.email, sparrows], ['Grade 3', '', null, '', third]]);
		const newSparrows = String(copied[0].id), newThird = String(copied[1].id);
		const [course] = await db()`select subject, weights from courses where class_id = ${newSparrows}`;
		assert.deepEqual([course.subject, course.weights], ['History', { Tests: 50, Quizzes: 20, Homework: 20, Projects: 10 }]);
		assert.equal(Number((await db()`select count(*)::int as n from class_students cs join classes c on c.id = cs.class_id where c.school_year = ${T}`)[0].n), 0, 'no students copied');
		assert.equal(await visible(page.locator('.cls-start')).count(), 0, 'the start panel is gone');
		assert.equal(await page.getByRole('button', { name: /^Copy \d+ class/ }).filter({ visible: true }).count(), 0, 'nothing left to copy');
		// Running it again (a stale tab): nothing new.
		const csrf = await page.locator('input[name="csrf"]').first().inputValue();
		const again = await page.request.post(base + yearPath(T), { form: { csrf, action: 'start' }, maxRedirects: 0 });
		assert.ok([200, 303, 302].includes(again.status()), `rerun answered ${again.status()}`);
		assert.equal((await classesIn(T)).length, 2, 'twice creates nothing new');

		// ---- Planning hints: last year's class on each returning card.
		const unplaced = column(page, '');
		assert.match(await unplaced.locator('.cls-card', { hasText: 'Ava Stone' }).locator('[data-hint]').innerText(), /last year: Sparrows/);
		assert.match(await unplaced.locator('.cls-card', { hasText: 'Cora Lane' }).locator('[data-hint]').innerText(), /last year: Grade 3/);
		assert.equal(await unplaced.locator('.cls-card', { hasText: 'Dax Reed' }).locator('[data-hint]').count(), 0, 'new students have no hint');
		// Ben is placed by hand somewhere else first: the helpers must leave him there.
		await nextLoad(page, () => card(page, 'Ben Hart').dragTo(column(page, newThird).locator('.board-cards')));
		assert.deepEqual(await placedIn(kids.Ben, T), [newThird]);
		const suggest = visible(page.locator('.cls-suggest'));
		await suggest.getByRole('button', { name: 'Place 2 in last year’s class' }).waitFor();
		await suggest.getByRole('button', { name: 'Place 2 by grade' }).waitFor();
		await shot(page, 'board-hints-desktop');
		await noOverflow(page, 'board hints desktop');
		await suggest.getByRole('button', { name: 'Place 2 in last year’s class' }).click();
		assert.match(await visible(page.locator('.confirm-ov')).innerText(), /Nobody already placed moves/);
		await confirmYes(page, 'Place them');
		assert.deepEqual(await placedIn(kids.Ava, T), [newSparrows]);
		assert.deepEqual(await placedIn(kids.Cora, T), [newThird]);
		assert.deepEqual(await placedIn(kids.Ben, T), [newThird], 'Ben stays where he was put');
		// By grade: Dax (3rd) joins Grade 3; Eli (5th) has no class for his grade; Sparrows (mixed) is never used.
		await visible(page.locator('.cls-suggest')).getByRole('button', { name: 'Place 1 by grade' }).click();
		await confirmYes(page, 'Place them');
		assert.deepEqual(await placedIn(kids.Dax, T), [newThird]);
		assert.deepEqual(await placedIn(kids.Eli, T), []);
		assert.equal(await visible(page.locator('.cls-suggest')).count(), 0, 'nothing left to suggest');
		assert.equal(Number((await db()`select count(*)::int as n from class_roster_events where school_year = ${T}`)[0].n), 0, 'planning logs nothing');

		// ---- Groupings: the picker stays hidden while only one grouping is in use.
		if (groupingCount === 1) assert.equal(await picker(page).count(), 0, 'one grouping: no picker');
		await nextLoad(page, () => visible(page.getByRole('link', { name: 'Groupings' })).click());
		const sheet = visible(page.locator('.ssheet'));
		await sheet.locator(`[data-grouping="${grouping.id}"]`).waitFor();
		assert.match(await sheet.locator(`[data-grouping="${grouping.id}"]`).innerText(), /In use/);
		await sheet.locator('.cls-group-add input[name="name"]').fill(`Math ${stamp}`);
		await nextLoad(page, () => sheet.getByRole('button', { name: 'Add grouping' }).click());
		const [math] = await db()`select id from class_groupings where name = ${`Math ${stamp}`}`;
		assert.ok(math, 'grouping added');
		madeGroupings.push(String(math.id));
		const mathRow = visible(page.locator('.ssheet')).locator(`[data-grouping="${math.id}"]`);
		await mathRow.locator('input[name="name"]').fill(`Maths ${stamp}`);
		await nextLoad(page, () => mathRow.getByRole('button', { name: 'Rename' }).click());
		assert.equal((await db()`select name from class_groupings where id = ${math.id}`)[0].name, `Maths ${stamp}`);
		const positions = async () => (await school.listGroupings()).map((item) => item.id);
		const before = await positions();
		await nextLoad(page, () => visible(page.locator('.ssheet')).getByRole('button', { name: `Move Maths ${stamp} up` }).click());
		const after = await positions();
		assert.equal(after.indexOf(String(math.id)), before.indexOf(String(math.id)) - 1, 'moved up one');
		await shot(page, 'groupings-desktop');
		// A second grouping with no classes this year: still no picker.
		await visit(page, yearPath(T));
		if (groupingCount === 1) assert.equal(await picker(page).count(), 0, 'a grouping with no classes this year stays out of the picker');
		// A class in it: the picker appears, with both.
		await nextLoad(page, () => visible(page.getByRole('link', { name: 'Add class' })).click());
		const form = visible(page.locator('.ssheet'));
		await form.locator('input[name="name"]').fill('Math 1');
		await form.locator('select[name="grouping"]').selectOption(String(math.id));
		await nextLoad(page, () => form.getByRole('button', { name: 'Save' }).click());
		const [mathClass] = await db()`select id from classes where school_year = ${T} and grouping_id = ${math.id}`;
		await visit(page, yearPath(T));
		await picker(page).getByRole('link', { name: grouping.name }).waitFor();
		await nextLoad(page, () => picker(page).getByRole('link', { name: `Maths ${stamp}` }).click());
		await column(page, String(mathClass.id)).waitFor();
		assert.equal(await column(page, '').locator('.cls-card').count(), 5, 'everyone is unplaced in Maths');
		await shot(page, 'board-picker-desktop');
		await visit(page, `${yearPath(T)}&view=list`);
		await picker(page).getByRole('link', { name: 'All' }).waitFor();
		await nextLoad(page, () => picker(page).getByRole('link', { name: `Maths ${stamp}` }).click());
		assert.equal(await visible(page.locator('table tbody tr')).count(), 1, 'the list shows that grouping only');
		await shot(page, 'list-picker-desktop');
		// In use: can't delete. Delete the class (planning, no work), then the grouping.
		await visit(page, `${yearPath(T)}&sheet=groupings`);
		assert.match(await visible(page.locator('.ssheet')).locator(`[data-grouping="${math.id}"]`).innerText(), /1 class/);
		await visit(page, `${yearPath(T)}&class=${mathClass.id}`);
		await visible(page.locator('.ssheet')).getByRole('button', { name: 'Delete' }).click();
		assert.match(await visible(page.locator('.confirm-ov')).innerText(), /assignments or grades can’t be deleted/);
		await confirmYes(page, 'Delete class');
		assert.equal((await db()`select 1 from classes where id = ${mathClass.id}`).length, 0);
		await visit(page, `${yearPath(T)}&sheet=groupings`);
		await visible(page.locator('.ssheet')).locator(`[data-grouping="${math.id}"]`).getByRole('button', { name: 'Delete' }).click();
		await confirmYes(page, 'Delete');
		assert.equal((await db()`select 1 from class_groupings where id = ${math.id}`).length, 0);
		await visit(page, yearPath(T));
		if (groupingCount === 1) assert.equal(await picker(page).count(), 0, 'back to one grouping: no picker');

		// ---- deleteClass guard: a class with assignments stays, with a clear message.
		const [subject] = await db()`select id from courses where class_id = ${newSparrows}`;
		const work = await school.saveCourseAssignment({ courseId: String(subject.id), title: 'Timeline', category: 'Projects', description: '', dueOn: `${T.slice(0, 4)}-09-10`, points: '20', graded: true, published: true });
		await visit(page, `${yearPath(T)}&class=${newSparrows}`);
		await visible(page.locator('.ssheet')).getByRole('button', { name: 'Delete' }).click();
		// A refused change rolls back and says why (an error toast); nothing is deleted.
		await visible(page.locator('.confirm-ov')).getByRole('button', { name: 'Delete class' }).click();
		const refusal = visible(page.locator('.toast.t-err'));
		await refusal.waitFor();
		assert.match(await refusal.innerText(), /can’t be deleted: its subjects have assignments/);
		assert.equal((await db()`select 1 from classes where id = ${newSparrows}`).length, 1);
		await shot(page, 'delete-guard-desktop');
		await db()`delete from assignments where id = ${work.id}`;

		// ---- Roster history (Official year): per year, and per class in the sheet.
		await school.placeStudent(kids.Ben, third, { effectiveOn: `${P.slice(0, 4)}-10-01`, reason: 'Reading level', actor: seed.office.email });
		await visit(page, yearPath(P));
		await nextLoad(page, () => visible(page.getByRole('link', { name: 'Roster history' })).click());
		const history = visible(page.locator('.ssheet'));
		await history.locator('[data-change]').first().waitFor();
		assert.equal(await history.locator('[data-change]').count(), 4);
		const latest = await history.locator('[data-change]').first().innerText();
		assert.match(latest, /Ben Hart\s*moved Sparrows → Grade 3/);
		assert.match(latest, /Effective Oct 1 · Office/);
		assert.match(latest, /Reading level/);
		assert.match(await history.innerText(), /Cora Lane\s*joined Grade 3[\s\S]*Grade placement/);
		await shot(page, 'history-desktop');
		await visit(page, `${yearPath(P)}&class=${sparrows}`);
		const classSheet = visible(page.locator('.ssheet section[aria-label="Roster history"]'));
		assert.equal(await classSheet.locator('[data-change]').count(), 3, 'Sparrows: Ava and Ben joining, and Ben leaving');
		await classSheet.scrollIntoViewIfNeeded();
		if (shots) await visible(page.locator('.ssheet')).screenshot({ path: `${shots}/class-history-desktop.png` });
		await context.close();
	}

	// ---- No prior year: the starter is offered, opt-in, and makes one class per grade.
	{
		for (const [kid, grade] of [['Ava', 'K'], ['Ben', '2'], ['Cora', '2']]) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kids[kid]}, ${S}, ${grade}, 'enrolled')`;
		const { context, page } = await open('office');
		await visit(page, yearPath(S));
		const start = visible(page.locator('.cls-start'));
		assert.match(await start.innerText(), /No classes to carry forward/);
		assert.equal((await classesIn(S)).length, 0, 'nothing is made until asked');
		await shot(page, 'starter-desktop');
		await nextLoad(page, () => start.getByRole('button', { name: 'Create one class per grade' }).click());
		const made = await classesIn(S);
		assert.deepEqual(made.map((row) => row.grade), ['K', '2']);
		assert.deepEqual(await placedIn(kids.Ben, S), [String(made[1].id)]);
		await context.close();
	}

	// ---- Phone: start panel, hints board, groupings and history sheets; no sideways scroll.
	{
		await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kids.Ava}, ${U}, '5', 'enrolled')`;
		const { context, page } = await open('office', { width: 390, height: 844 });
		await visit(page, yearPath(U));
		await visible(page.locator('.cls-start')).waitFor();
		await noOverflow(page, 'start planning phone');
		await shot(page, 'start-planning-phone');
		await visit(page, yearPath(T));
		await board(page).waitFor();
		await noOverflow(page, 'board phone');
		await shot(page, 'board-hints-phone');
		await visit(page, `${yearPath(T)}&sheet=groupings`);
		await visible(page.locator('.cls-groups')).waitFor();
		await noOverflow(page, 'groupings phone');
		await shot(page, 'groupings-phone');
		await visit(page, `${yearPath(P)}&sheet=history`);
		await visible(page.locator('.cls-hist')).waitFor();
		await noOverflow(page, 'history phone');
		await shot(page, 'history-phone');
		await context.close();
	}

	// ---- Gate: a teacher can't open a course in a Planning year, even by URL.
	{
		await db()`insert into classes (id, school_year, name, grade, kind, teacher_email, grouping_id) values (${draft}, ${current}, ${`Draft ${stamp}`}, '', 'homeroom', ${seed.teacherParent.email}, ${grouping.id})`;
		await db()`insert into courses (id, class_id, subject, teacher_email, grading, position) values (${draftCourse}, ${draft}, 'Latin', '', 'letter', 0)`;
		await db()`insert into school_years (school_year, status, primary_grouping_id) values (${current}, 'planning', ${grouping.id}) on conflict (school_year) do update set status = 'planning'`;
		const { context, page } = await open('teacherParent');
		await page.goto(`${base}/staff/courses/${draftCourse}`, { waitUntil: 'networkidle' });
		assert.ok(!page.url().includes(draftCourse), `redirected away from a Planning course (at ${page.url()})`);
		await db()`update school_years set status = 'official' where school_year = ${current}`;
		await page.goto(`${base}/staff/courses/${draftCourse}`, { waitUntil: 'networkidle' });
		assert.ok(page.url().includes(draftCourse), 'reachable once official');
		await context.close();
	}

	assert.equal(Number((await db()`select count(*)::int as n from email_log`)[0].n), emailsBefore, 'no email was attempted');
	assert.deepEqual(errors, []);
	console.log('classes rollover: ok');
} finally {
	if (savedCurrent) await db()`update school_years set status = ${savedCurrent.status}, primary_grouping_id = ${savedCurrent.primary_grouping_id} where school_year = ${current}`;
	else await db()`delete from school_years where school_year = ${current}`;
	await db()`delete from class_roster_events where child_id = any(${Object.values(kids)}::uuid[])`;
	await db()`delete from classes where school_year = any(${years}) or id = ${draft}`;
	await db()`delete from families where id = ${fam}`;
	await db()`delete from school_years where school_year = any(${years})`;
	await db()`delete from school_terms where school_year = any(${years})`;
	if (madeGroupings.length) await db()`delete from class_groupings where id = any(${madeGroupings}::uuid[])`;
	await browser.close();
	await db().end();
}

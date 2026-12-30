import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Classes lifecycle against a real database: one class per grouping per year (a DB rule),
 * Planning vs Official placement (confirm + log), soft capacity, the Official gate for
 * teachers and families, per-year attendance grouping, Make official / revert, and the
 * migration rerunning over older duplicate-homeroom data. Uses far-future years and its
 * own families, removed afterwards. Sends no email.
 */
test('classes lifecycle: groupings, placement, official lock, gate, migration', async (t) => {
	if (!process.env.DATABASE_URL) { t.skip('DATABASE_URL is not set'); return; }
	delete process.env.RESEND_API_KEY;
	const school = await import('@tca/school');
	const { CLASSES_LIFECYCLE_SQL } = await import('../packages/school/src/classes-schema.ts');
	const { SCHEMA_SQL, MIGRATION_SQL } = await import('../packages/school/src/schema.ts');
	const { db, dbReady } = school;
	await dbReady();
	const stamp = Date.now();
	const P = '2091–92', O = '2092–93', A = '2093–94', B = '2094–95', M = '2095–96';
	const years = [P, O, A, B, M];
	const email = (name) => `${name}-${stamp}@example.com`;
	const ids = { family: randomUUID(), teacher: randomUUID(), kids: Array.from({ length: 6 }, () => randomUUID()) };
	const groups = { humanities: randomUUID(), math: randomUUID() };
	const made = [];
	const klass = async (year, name, extra = {}) => {
		const outcome = await school.saveClass({ year, name: `${name} ${stamp}`, grade: '', teacherEmail: extra.teacher ?? '', groupingId: extra.grouping, capacity: extra.capacity, description: extra.description });
		assert.equal(outcome.ok, true, outcome.error);
		made.push(outcome.id);
		return outcome.id;
	};
	const kindOf = async (id) => (await db()`select kind from classes where id = ${id}`)[0].kind;
	const emailsBefore = Number((await db()`select count(*)::int as n from email_log`)[0].n);
	try {
		await db()`insert into families (id, name, email, phone, password_hash, roles) values (${ids.family}, 'Lifecycle Family', ${email('family')}, '', 'hash', ${['guardian']}), (${ids.teacher}, 'Lifecycle Teacher', ${email('teacher')}, '', 'hash', ${['staff']})`;
		await school.getFamily(ids.family); await school.getFamily(ids.teacher);
		await db()`update family_emails set roles = ${['staff']} where family_id = ${ids.teacher}`;
		for (const [index, id] of ids.kids.entries()) await db()`insert into children (id, family_id, kind, name, grade, position) values (${id}, ${ids.family}, 'student', ${`Kid${index} Life${stamp}`}, '3', ${index})`;
		await db()`insert into class_groupings (id, name, position) values (${groups.humanities}, ${`Humanities ${stamp}`}, 50), (${groups.math}, ${`Math ${stamp}`}, 51)`;
		for (const year of years) await db()`insert into school_years (school_year, status, primary_grouping_id) values (${year}, 'planning', ${groups.humanities})`;
		for (const kid of ids.kids) for (const year of [P, O]) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kid}, ${year}, '3', 'enrolled')`;
		const [k0, k1, k2, k3, k4, k5] = ids.kids;

		// ---- Missing year rows: Official once begun, Planning if future.
		assert.equal(school.defaultStatus('2020–21', '2026–27'), 'official');
		assert.equal(school.defaultStatus('2026–27', '2026–27'), 'official');
		assert.equal(school.defaultStatus('2027–28', '2026–27'), 'planning');
		assert.equal((await school.schoolYearInfo('2099–00')).status, 'planning');

		// ---- kind follows the year's attendance grouping; ungrouped is a section.
		const pa = await klass(P, 'Primary A', { grouping: groups.humanities, capacity: 2, description: 'Budding', teacher: email('teacher') });
		const pb = await klass(P, 'Primary B', { grouping: groups.humanities });
		const pm = await klass(P, 'Math 1', { grouping: groups.math });
		const pl = await klass(P, 'Latin elective', { grouping: null });
		assert.equal(await kindOf(pa), 'homeroom');
		assert.equal(await kindOf(pm), 'section');
		assert.equal(await kindOf(pl), 'section');

		// ---- DB rule: one class per grouping per year; ungrouped sections don't count.
		await db()`insert into class_students (class_id, child_id) values (${pa}, ${k0})`;
		await assert.rejects(db()`insert into class_students (class_id, child_id) values (${pb}, ${k0})`, (error) => error.code === '23505', 'second class in the same grouping and year');
		await db()`insert into class_students (class_id, child_id) values (${pm}, ${k0})`;
		await db()`insert into class_students (class_id, child_id) values (${pl}, ${k0})`;
		const [row] = await db()`select school_year, grouping_id from class_students where class_id = ${pa} and child_id = ${k0}`;
		assert.deepEqual([row.school_year, String(row.grouping_id)], [P, groups.humanities], 'roster rows carry their class year and grouping');

		// ---- Planning: free placement, nothing logged; a move leaves the sibling class.
		assert.deepEqual(await school.placeStudent(k0, pb), { ok: true, logged: false });
		assert.deepEqual((await db()`select class_id from class_students where child_id = ${k0} and grouping_id = ${groups.humanities}`).map((r) => String(r.class_id)), [pb]);
		assert.ok((await db()`select 1 from class_students where child_id = ${k0} and class_id = ${pm}`).length, 'other groupings untouched');
		for (const kid of [k1, k2, k3]) assert.equal((await school.placeStudent(kid, pa)).ok, true);
		assert.equal((await school.rosterEvents(P)).length, 0, 'planning writes no events');

		// ---- Soft capacity: 3 of 2 is allowed, and flagged.
		const board = await school.placementBoard(P, groups.humanities);
		const boardA = board.classes.find((item) => item.id === pa);
		assert.equal(boardA.students.length, 3);
		assert.equal(boardA.capacity, 2);
		assert.equal(boardA.description, 'Budding');
		assert.deepEqual(board.unplaced.map((kid) => kid.id).sort(), [k4, k5].sort(), 'enrolled students in no class of the grouping');

		// ---- setRoster diffs: only the class's own changes, other students untouched.
		const roster = await school.setRoster(pb, [k0, k4]);
		assert.deepEqual(roster, { ok: true, changed: 1 });
		assert.deepEqual((await db()`select child_id from class_students where class_id = ${pa} order by child_id`).map((r) => String(r.child_id)), [k1, k2, k3].sort());
		assert.deepEqual(await school.setRoster(pb, [k0]), { ok: true, changed: 1 });
		assert.deepEqual(await school.setRoster(pb, [k0, k1]), { ok: true, changed: 1 }, 'adding k1 moves them from Primary A');
		assert.equal((await db()`select 1 from class_students where class_id = ${pa} and child_id = ${k1}`).length, 0);

		// ---- Withdrawn but placed: flagged on the board.
		await db()`update enrollments set status = 'withdrawn' where child_id = ${k2} and school_year = ${P}`;
		await db()`update enrollments set status = 'pending' where child_id = ${k5} and school_year = ${P}`;
		const flagged = await school.placementBoard(P, groups.humanities);
		assert.equal(flagged.classes.find((item) => item.id === pa).students.find((kid) => kid.id === k2).status, 'withdrawn');
		assert.equal(flagged.unplaced.find((kid) => kid.id === k5).status, 'pending');

		// ---- Make official: warnings only, then it locks.
		await school.placeStudent(k4, pa); // Primary A: 3 of 2
		await school.placeStudent(k1, null, { from: pb }); // k1: enrolled, unplaced
		await school.placeStudent(k5, pb); // k5: placed while pending
		const warnings = (await school.officialWarnings(P)).map((item) => item.key);
		for (const key of ['unplaced', 'no-teacher', 'over', 'pending']) assert.ok(warnings.includes(key), `warns ${key}: ${warnings}`);
		assert.deepEqual(await school.makeOfficial(P, email('admin')), { ok: true });
		const info = await school.schoolYearInfo(P);
		assert.equal(info.status, 'official');
		assert.equal(info.madeOfficialBy, email('admin'));
		assert.ok(info.madeOfficialAt);

		// ---- Official lock: no confirmation, no change; with one, a logged event.
		const blocked = await school.placeStudent(k1, pa);
		assert.equal(blocked.ok, false);
		assert.equal(blocked.code, 'confirm');
		assert.equal((await db()`select 1 from class_students where child_id = ${k1}`).length, 0);
		const rosterBlocked = await school.setRoster(pa, [k3, k1]);
		assert.equal(rosterBlocked.ok, false, 'setRoster in an official year needs the confirmation too');
		assert.equal((await db()`select 1 from class_students where child_id = ${k4} and class_id = ${pa}`).length, 1, 'and changes nothing (all or nothing)');
		assert.deepEqual(await school.placeStudent(k1, pa, { effectiveOn: '2091-09-02', reason: 'Reading level', actor: email('admin') }), { ok: true, logged: true });
		assert.deepEqual(await school.placeStudent(k1, pb, { effectiveOn: '2091-10-01', actor: email('admin') }), { ok: true, logged: true });
		assert.deepEqual(await school.placeStudent(k2, null, { from: pa, effectiveOn: '2091-10-02', reason: 'Withdrew' }), { ok: true, logged: true });
		const events = await school.rosterEvents(P);
		assert.equal(events.length, 3);
		const add = events.find((item) => item.effectiveOn === '2091-09-02');
		assert.deepEqual([add.childId, add.fromClassId, add.toClassId, add.reason, add.actor], [k1, null, pa, 'Reading level', email('admin')]);
		const move = events.find((item) => item.effectiveOn === '2091-10-01');
		assert.deepEqual([move.fromClassId, move.toClassId], [pa, pb]);
		const remove = events.find((item) => item.effectiveOn === '2091-10-02');
		assert.deepEqual([remove.childId, remove.fromClassId, remove.toClassId], [k2, pa, null]);

		// ---- The gate: a teacher sees an Official year, never a Planning one.
		assert.equal((await school.teachingFor(email('teacher'), false, P)).classes.length, 1);
		const ot = await klass(O, 'Planned', { grouping: groups.humanities, teacher: email('teacher') });
		await school.placeStudent(k0, ot);
		assert.equal((await school.teachingFor(email('teacher'), false, O)).classes.length, 0, 'teacher: no planning classes');
		assert.equal((await school.listClasses(O, { official: true })).length, 0);
		assert.equal((await school.teachingFor(email('teacher'), true, O)).classes.length, 1, 'admins see the draft');

		// ---- Families and teachers this year: a Planning current year is hidden everywhere they look.
		const current = school.schoolYearOf();
		const [saved] = await db()`select * from school_years where school_year = ${current}`;
		const cur = await klass(current, 'Current draft', { grouping: groups.humanities, teacher: email('teacher') });
		await db()`insert into class_students (class_id, child_id) values (${cur}, ${k5})`;
		await db()`update classes set kind = 'homeroom' where id = ${cur}`; // as if Humanities took attendance this year
		const teacherViewer = { email: email('teacher'), admin: false, staff: true };
		try {
			await db()`insert into school_years (school_year, status) values (${current}, 'planning') on conflict (school_year) do update set status = 'planning'`;
			assert.deepEqual(await school.childTeachers(k5), [], 'family: no teacher from a planning year');
			assert.equal(await school.canSeeChild(k5, teacherViewer), false, 'teacher: not through a planning class');
			assert.equal((await school.teachingFor(email('teacher'), false)).classes.length, 0);
			await db()`update school_years set status = 'official' where school_year = ${current}`;
			const teachers = await school.childTeachers(k5);
			assert.equal(teachers[0]?.email, email('teacher'));
			assert.equal(teachers[0]?.role, `Humanities ${stamp}`, 'labeled by the grouping name, not “Homeroom”');
			assert.equal(await school.canSeeChild(k5, teacherViewer), true);
		} finally {
			if (saved) await db()`update school_years set status = ${saved.status}, primary_grouping_id = ${saved.primary_grouping_id} where school_year = ${current}`;
			else await db()`delete from school_years where school_year = ${current}`;
		}

		// ---- Archived: an Official year before this one is read-only.
		await db()`insert into school_years (school_year, status) values ('1990–91', 'official') on conflict (school_year) do nothing`;
		const old = randomUUID();
		await db()`insert into classes (id, school_year, name, grouping_id) values (${old}, '1990–91', ${`Old ${stamp}`}, ${groups.humanities})`;
		made.push(old);
		const archived = await school.placeStudent(k0, old, { effectiveOn: '1990-09-01' });
		assert.equal(archived.code, 'archived');

		// ---- Revert: only while the year has no attendance or scores.
		assert.deepEqual(await school.revertToPlanning(P), { ok: true });
		assert.equal((await school.schoolYearInfo(P)).status, 'planning');
		await school.makeOfficial(P, email('admin'));
		await db()`insert into attendance (child_id, day, status, reported_by) values (${k1}, '2091-09-03', 'absent', 'test')`;
		const stuck = await school.revertToPlanning(P);
		assert.equal(stuck.ok, false);
		assert.match(stuck.error, /attendance/);

		// ---- Attendance grouping per year: switching B leaves A alone; blocked once attendance exists.
		const ah = await klass(A, 'A hum', { grouping: groups.humanities });
		const am = await klass(A, 'A math', { grouping: groups.math });
		const bh = await klass(B, 'B hum', { grouping: groups.humanities });
		const bm = await klass(B, 'B math', { grouping: groups.math });
		assert.deepEqual(await school.setAttendanceGrouping(B, groups.math), { ok: true });
		assert.deepEqual([await kindOf(bh), await kindOf(bm)], ['section', 'homeroom']);
		assert.deepEqual([await kindOf(ah), await kindOf(am)], ['homeroom', 'section'], 'the other year is untouched');
		assert.equal((await school.setAttendanceGrouping(P, groups.math)).ok, false, 'not once attendance is taken');
		assert.equal(await kindOf(pa), 'homeroom');
		assert.deepEqual(await school.setAttendanceGrouping(B, null), { ok: true });
		assert.deepEqual([await kindOf(bh), await kindOf(bm)], ['section', 'section']);
		assert.ok((await school.officialWarnings(B)).some((item) => item.key === 'no-grouping'));

		// ---- Moving a class to another grouping moves its roster rows, or refuses on a clash.
		await school.placeStudent(k0, ah); await school.placeStudent(k0, am);
		const moved = await school.saveClass({ id: ah, year: A, name: `A hum ${stamp}`, grade: '', teacherEmail: '', groupingId: groups.math });
		assert.equal(moved.ok, false, 'k0 would be in two Math classes');
		assert.equal(String((await db()`select grouping_id from classes where id = ${ah}`)[0].grouping_id), groups.humanities);
		await school.placeStudent(k0, null, { from: am });
		assert.equal((await school.saveClass({ id: ah, year: A, name: `A hum ${stamp}`, grade: '', teacherEmail: '', groupingId: groups.math })).ok, true);
		assert.equal(String((await db()`select grouping_id from class_students where class_id = ${ah} and child_id = ${k0}`)[0].grouping_id), groups.math);
		assert.equal(await kindOf(ah), 'section');

		// ---- The migration reruns cleanly, including over older data with a child in two homerooms.
		const legacy = { one: randomUUID(), two: randomUUID() };
		await db().begin(async (sql) => {
			await sql`insert into classes (id, school_year, name, kind) values (${legacy.one}, ${M}, 'Legacy 1', 'homeroom'), (${legacy.two}, ${M}, 'Legacy 2', 'homeroom')`;
			await sql`insert into class_students (class_id, child_id) values (${legacy.one}, ${k0}), (${legacy.two}, ${k0}), (${legacy.one}, ${k1})`;
			await sql`update class_students set school_year = null where class_id in (${legacy.one}, ${legacy.two})`;
			await sql`select set_config('tca.incoming_writes', 'off', true)`;
			for (let run = 0; run < 2; run += 1) {
				await sql.unsafe(SCHEMA_SQL + MIGRATION_SQL).simple();
				await sql.unsafe(CLASSES_LIFECYCLE_SQL).simple();
			}
			const classes = await sql`select grouping_id from classes where id in (${legacy.one}, ${legacy.two})`;
			assert.ok(classes.every((item) => String(item.grouping_id) === groups.humanities), 'legacy homerooms join the year’s attendance grouping');
			const rows = await sql`select class_id, child_id, school_year, grouping_id from class_students where class_id in (${legacy.one}, ${legacy.two})`;
			for (const item of rows.filter((r) => String(r.child_id) === k0)) assert.equal(item.grouping_id, null, 'the doubled child is left for a person');
			const single = rows.find((r) => String(r.child_id) === k1);
			assert.equal(String(single.grouping_id), groups.humanities);
			assert.equal(single.school_year, M);
			throw Object.assign(new Error('rollback'), { rollback: true });
		}).catch((error) => { if (!error.rollback) throw error; });

		// ---- Doubled data shows on the page and resolves by placing the child once.
		await db()`insert into classes (id, school_year, name, kind) values (${legacy.one}, ${M}, 'Legacy 1', 'homeroom'), (${legacy.two}, ${M}, 'Legacy 2', 'homeroom')`;
		made.push(legacy.one, legacy.two);
		await db()`insert into class_students (class_id, child_id) values (${legacy.one}, ${k0}), (${legacy.two}, ${k0})`;
		await db()`update classes set grouping_id = ${groups.humanities} where id in (${legacy.one}, ${legacy.two})`;
		assert.deepEqual((await school.doubledPlacements(M)).map((item) => item.id), [k0]);
		assert.deepEqual(await school.placeStudent(k0, legacy.one), { ok: true, logged: false });
		assert.deepEqual(await school.doubledPlacements(M), []);
		assert.equal(String((await db()`select grouping_id from class_students where class_id = ${legacy.one} and child_id = ${k0}`)[0].grouping_id), groups.humanities);

		// ---- Zero emails from any of it.
		assert.equal(Number((await db()`select count(*)::int as n from email_log`)[0].n), emailsBefore, 'no email was attempted');
	} finally {
		await db()`delete from attendance where child_id = any(${ids.kids}::uuid[])`;
		await db()`delete from class_roster_events where child_id = any(${ids.kids}::uuid[])`;
		await db()`delete from classes where id = any(${made}::uuid[])`;
		await db()`delete from children where id = any(${ids.kids}::uuid[])`;
		await db()`delete from families where id in (${ids.family}, ${ids.teacher})`;
		await db()`delete from school_years where school_year = any(${[...years, '1990–91']})`;
		await db()`delete from class_groupings where id in (${groups.humanities}, ${groups.math})`;
	}
});

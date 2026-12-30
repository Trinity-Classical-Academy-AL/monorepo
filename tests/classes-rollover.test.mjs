import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * Classes PR 2 against a real database: carry-forward rollover (idempotent, courses and
 * weights copied, rosters not), the opt-in one-class-per-grade starter, Planning-only
 * suggestions that only add, grouping management, the deleteClass guard, the Official gate
 * over every non-admin path, and the roster history. Uses far-future years and its own
 * families, removed afterwards. Sends no email.
 */
test('classes rollover, suggestions, groupings, delete guard, gate sweep, history', async (t) => {
	if (!process.env.DATABASE_URL) { t.skip('DATABASE_URL is not set'); return; }
	delete process.env.RESEND_API_KEY;
	const school = await import('@tca/school');
	const { db, dbReady } = school;
	await dbReady();
	const stamp = Date.now();
	const R0 = '2081–82', R1 = '2082–83', S0 = '2071–72', S1 = '2072–73';
	const years = [R0, R1, S0, S1];
	const email = (name) => `${name}-${stamp}@example.com`;
	const ids = { family: randomUUID(), teacher: randomUUID(), kids: Array.from({ length: 7 }, () => randomUUID()) };
	const groups = { cohorts: randomUUID(), math: randomUUID() };
	const made = [];
	const extraGroups = [];
	const klass = async (year, name, extra = {}) => {
		const outcome = await school.saveClass({ year, name: `${name} ${stamp}`, grade: extra.grade ?? '', teacherEmail: extra.teacher ?? '', groupingId: extra.grouping, capacity: extra.capacity, description: extra.description });
		assert.equal(outcome.ok, true, outcome.error);
		made.push(outcome.id);
		return outcome.id;
	};
	const classesOf = async (year) => db()`select * from classes where school_year = ${year} order by position, name`;
	const placedIn = async (kid, year) => (await db()`select cs.class_id from class_students cs join classes c on c.id = cs.class_id where cs.child_id = ${kid} and c.school_year = ${year}`).map((row) => String(row.class_id));
	const emailsBefore = Number((await db()`select count(*)::int as n from email_log`)[0].n);
	try {
		await db()`insert into families (id, name, email, phone, password_hash, roles) values (${ids.family}, 'Rollover Family', ${email('family')}, '', 'hash', ${['guardian']}), (${ids.teacher}, 'Rollover Teacher', ${email('teacher')}, '', 'hash', ${['staff']})`;
		await school.getFamily(ids.family); await school.getFamily(ids.teacher);
		await db()`update family_emails set roles = ${['staff']} where family_id = ${ids.teacher}`;
		for (const [index, id] of ids.kids.entries()) await db()`insert into children (id, family_id, kind, name, grade, position) values (${id}, ${ids.family}, 'student', ${`Kid${index} Roll${stamp}`}, '3', ${index})`;
		await db()`insert into class_groupings (id, name, position) values (${groups.cohorts}, ${`Cohorts ${stamp}`}, 60), (${groups.math}, ${`Math ${stamp}`}, 61)`;
		await db()`insert into school_years (school_year, status, made_official_at, primary_grouping_id) values (${R0}, 'official', now(), ${groups.cohorts}), (${S0}, 'planning', null, ${groups.cohorts})`;
		const [k0, k1, k2, k3, k4, k5, k6] = ids.kids;

		// ---- Last year: two cohorts (one mixed, one 3rd grade), a math class, an elective; with subjects and students.
		const c1 = await klass(R0, 'Primary C', { grouping: groups.cohorts, capacity: 10, description: 'Readers I', teacher: email('teacher') });
		const c2 = await klass(R0, 'Third', { grouping: groups.cohorts, grade: '3', capacity: 12 });
		const m1 = await klass(R0, 'Math A', { grouping: groups.math, teacher: email('teacher') });
		const e1 = await klass(R0, 'Latin elective', { grouping: null });
		assert.equal((await school.saveCourse({ classId: c1, subject: 'History', teacherEmail: email('teacher'), grading: 'letter', weights: { Tests: '50', Quizzes: '10', Homework: '30', Projects: '10' } })).ok, true);
		assert.equal((await school.saveCourse({ classId: c1, subject: 'Literature', teacherEmail: '', grading: 'mark' })).ok, true);
		for (const kid of [k0, k1]) await school.placeStudent(kid, c1, { effectiveOn: '2081-08-20' });
		await school.placeStudent(k2, c2, { effectiveOn: '2081-08-20' });
		await school.placeStudent(k0, m1, { effectiveOn: '2081-08-20' });

		// ---- Rollover: only into a Planning year; copies classes, subjects with weights, lineage, attendance grouping.
		assert.equal((await school.carryForwardPreview(R1)).pending, 4);
		assert.equal((await school.startPlanning(R0)).ok, false, 'an official year is not a rollover target');
		const first = await school.startPlanning(R1);
		assert.deepEqual(first, { ok: true, created: 4, from: R0 });
		const info = await school.schoolYearInfo(R1);
		assert.equal(info.status, 'planning', 'a new year starts in planning');
		assert.equal(info.primaryGroupingId, groups.cohorts, 'attendance grouping carried');
		const next = await classesOf(R1);
		assert.equal(next.length, 4);
		const carried = (from) => next.find((row) => String(row.carried_from) === from);
		const n1 = carried(c1), n2 = carried(c2), nm = carried(m1), ne = carried(e1);
		assert.deepEqual([n1.name, n1.description, String(n1.grouping_id), n1.capacity, n1.teacher_email, n1.kind], [`Primary C ${stamp}`, 'Readers I', groups.cohorts, 10, email('teacher'), 'homeroom']);
		assert.deepEqual([n2.grade, n2.capacity], ['3', 12]);
		assert.deepEqual([String(nm.grouping_id), nm.kind], [groups.math, 'section']);
		assert.equal(ne.grouping_id, null);
		const courses = await db()`select subject, teacher_email, grading, weights from courses where class_id = ${n1.id} order by subject`;
		assert.deepEqual(courses.map((row) => [row.subject, row.teacher_email, row.grading]), [['History', email('teacher'), 'letter'], ['Literature', '', 'mark']]);
		assert.deepEqual(courses[0].weights, { Tests: 50, Quizzes: 10, Homework: 30, Projects: 10 }, 'weights copied');
		assert.equal(Number((await db()`select count(*)::int as n from class_students cs join classes c on c.id = cs.class_id where c.school_year = ${R1}`)[0].n), 0, 'rosters never copied');
		made.push(...next.map((row) => String(row.id)));

		// ---- Idempotent: a second run creates nothing new (no classes, no courses).
		const coursesBefore = Number((await db()`select count(*)::int as n from courses co join classes c on c.id = co.class_id where c.school_year = ${R1}`)[0].n);
		assert.deepEqual(await school.startPlanning(R1), { ok: true, created: 0, from: R0 });
		assert.equal((await classesOf(R1)).length, 4);
		assert.equal(Number((await db()`select count(*)::int as n from courses co join classes c on c.id = co.class_id where c.school_year = ${R1}`)[0].n), coursesBefore);
		assert.equal((await school.carryForwardPreview(R1)).pending, 0);
		// A class added to last year later is the only one copied next time.
		const late = await klass(R0, 'Late', { grouping: groups.cohorts });
		assert.deepEqual(await school.startPlanning(R1), { ok: true, created: 1, from: R0 });
		made.push(String((await db()`select id from classes where carried_from = ${late}`)[0].id));
		await assert.rejects(db()`insert into classes (id, school_year, name, carried_from) values (${randomUUID()}, ${R1}, 'dup', ${c1})`, (error) => error.code === '23505', 'unique (school_year, carried_from)');

		// ---- Suggestions (Planning only): last year's class, and two helpers that only add.
		for (const kid of [k0, k1, k2, k3, k4]) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kid}, ${R1}, ${kid === k3 ? '3' : kid === k4 ? '5' : '4'}, 'enrolled')`;
		await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${k5}, ${R1}, '3', 'waitlisted')`;
		const hints = await school.placementHints(R1, groups.cohorts);
		assert.equal(hints.get(k0).lastClassName, `Primary C ${stamp}`);
		assert.equal(hints.get(k0).nextClassId, String(n1.id));
		assert.equal(hints.get(k2).lastClassName, `Third ${stamp}`);
		assert.equal(hints.has(k3), false, 'new students have no hint');
		// k1 is already placed elsewhere this year: the helper must not move them.
		await school.placeStudent(k1, String(n2.id));
		assert.equal(hints.has(k1), true);
		assert.deepEqual(await school.suggestionCounts(R1, groups.cohorts), { returning: 2, byGrade: 1 });
		const returning = await school.placeReturning(R1, groups.cohorts, { actor: email('admin') });
		assert.deepEqual(returning, { ok: true, placed: 2 });
		assert.deepEqual(await placedIn(k0, R1), [String(n1.id)]);
		assert.deepEqual(await placedIn(k2, R1), [String(n2.id)], 'k2 joins the class carried from Third');
		assert.deepEqual(await placedIn(k1, R1), [String(n2.id)], 'an already-placed student never moves');
		// By grade: only classes with a grade; k3 (grade 3) joins the 3rd-grade class; k4 (grade 5) has none.
		const byGrade = await school.placeByGrade(R1, groups.cohorts);
		assert.deepEqual(byGrade, { ok: true, placed: 1, ambiguous: 0 });
		assert.deepEqual(await placedIn(k3, R1), [String(n2.id)]);
		assert.deepEqual(await placedIn(k4, R1), []);
		assert.deepEqual(await placedIn(k5, R1), [], 'waitlisted is never placed');
		assert.deepEqual(await school.placeReturning(R1, groups.cohorts), { ok: true, placed: 0 }, 'a second run adds nothing');
		// Two classes for one grade: skipped, not guessed.
		const twin = await klass(R1, 'Fifth A', { grouping: groups.cohorts, grade: '5' });
		await klass(R1, 'Fifth B', { grouping: groups.cohorts, grade: '5' });
		assert.deepEqual(await school.placeByGrade(R1, groups.cohorts), { ok: true, placed: 0, ambiguous: 1 });
		assert.equal((await school.rosterEvents(R1)).length, 0, 'planning helpers log nothing');
		// Official: helpers refuse.
		await school.makeOfficial(R1, email('admin'));
		assert.equal((await school.placeReturning(R1, groups.cohorts)).ok, false);
		assert.equal((await school.placeByGrade(R1, groups.cohorts)).ok, false);
		assert.equal((await school.startPlanning(R1)).ok, false);

		// ---- deleteClass guard.
		// Official with students: refused, with a clear message; once empty, allowed.
		const refusedFull = await school.deleteClass(String(n2.id));
		assert.equal(refusedFull.ok, false);
		assert.match(refusedFull.error, /students? and .* is official/);
		assert.deepEqual(await school.deleteClass(twin), { ok: true }, 'an empty class in an official year can go');
		assert.equal((await db()`select 1 from classes where id = ${twin}`).length, 0);
		// Assignments or scores: refused in any year.
		const [course] = await db()`select id from courses where class_id = ${n1.id} limit 1`;
		const assignment = await school.saveCourseAssignment({ courseId: String(course.id), title: 'Essay', category: 'Homework', description: '', dueOn: '2082-09-10', points: '10', graded: true, published: true });
		assert.equal(assignment.ok, true);
		await school.revertToPlanning(R1);
		const refusedWork = await school.deleteClass(String(n1.id));
		assert.equal(refusedWork.ok, false);
		assert.match(refusedWork.error, /assignments/);
		await db()`insert into scores (assignment_id, child_id, points) values (${assignment.id}, ${k0}, 9)`;
		assert.match((await school.deleteClass(String(n1.id))).error, /assignments and grades/);
		await db()`delete from assignments where id = ${assignment.id}`;
		// Planning, no work: deletes even with students.
		assert.deepEqual(await school.deleteClass(String(ne.id)), { ok: true });

		// ---- Roster history: official changes, per year and per class, with names, effective date, reason, actor.
		await school.makeOfficial(R1, email('admin'));
		await school.placeStudent(k4, String(n1.id), { effectiveOn: '2082-09-01', reason: 'Late enrollee', actor: email('teacher') });
		await school.placeStudent(k4, String(n2.id), { effectiveOn: '2082-10-01', reason: 'Reading level', actor: email('teacher') });
		await school.placeStudent(k4, null, { from: String(n2.id), effectiveOn: '2082-11-01', actor: email('teacher') });
		const history = await school.rosterHistory(R1);
		assert.equal(history.length, 3);
		const [removed, moved, added] = history;
		assert.deepEqual([added.childName, added.fromName, added.toName, added.effectiveOn, added.reason, added.actorName], [`Kid4 Roll${stamp}`, '', `Primary C ${stamp}`, '2082-09-01', 'Late enrollee', 'Rollover Teacher']);
		assert.deepEqual([moved.fromName, moved.toName, moved.reason], [`Primary C ${stamp}`, `Third ${stamp}`, 'Reading level']);
		assert.deepEqual([removed.fromName, removed.toClassId], [`Third ${stamp}`, null]);
		assert.equal((await school.rosterHistory(R1, String(n1.id))).length, 2, 'per class: into and out of it');
		assert.equal((await school.rosterHistory(R0)).length, 4, 'per year: last year keeps its own four placements');
		// Renamed classes keep reading; a deleted class keeps the name it had.
		const gone = await klass(R1, 'Short-lived', { grouping: null });
		await school.placeStudent(k6, gone, { effectiveOn: '2082-11-02', actor: email('teacher') });
		await school.placeStudent(k6, null, { from: gone, effectiveOn: '2082-11-03', actor: email('teacher') });
		assert.deepEqual(await school.deleteClass(gone), { ok: true });
		const after = (await school.rosterHistory(R1)).filter((item) => item.childId === k6);
		assert.ok(after.every((item) => item.fromName === `Short-lived ${stamp}` || item.toName === `Short-lived ${stamp}`), 'names survive deletion');

		// ---- No prior year: the starter is opt-in, makes one class per grade, places by grade, and only adds.
		assert.equal((await school.carryForwardPreview(S1)).classes, 0);
		await db()`insert into school_years (school_year, status, primary_grouping_id) values (${S1}, 'planning', ${groups.cohorts})`;
		assert.deepEqual(await school.startPlanning(S1), { ok: true, created: 0, from: S0 }, 'nothing to carry, nothing made');
		assert.equal((await classesOf(S1)).length, 0, 'no class is made without the opt-in');
		for (const [kid, grade] of [[k0, 'K'], [k1, '2'], [k2, '2'], [k3, '']]) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kid}, ${S1}, ${grade}, 'enrolled')`;
		await db()`update children set grade = '' where id = ${k3}`;
		const starter = await school.createGradeClasses(S1);
		assert.deepEqual(starter, { ok: true, created: 2, placed: 3 });
		const starters = await classesOf(S1);
		made.push(...starters.map((row) => String(row.id)));
		assert.deepEqual(starters.map((row) => [row.grade, row.kind, String(row.grouping_id)]), [['K', 'homeroom', groups.cohorts], ['2', 'homeroom', groups.cohorts]]);
		assert.ok(Number((await db()`select count(*)::int as n from courses where class_id = ${starters[0].id}`)[0].n) > 0, 'usual subjects');
		assert.deepEqual(await school.createGradeClasses(S1), { ok: true, created: 0, placed: 0 }, 'rerun adds nothing');
		await db()`update children set grade = '3' where id = ${k3}`;

		// ---- Groupings: create, rename (unique), reorder, delete only when unused.
		const added2 = await school.saveGrouping({ name: `  Grammar   ${stamp} ` });
		assert.equal(added2.ok, true);
		extraGroups.push(added2.id);
		assert.equal((await db()`select name from class_groupings where id = ${added2.id}`)[0].name, `Grammar ${stamp}`);
		assert.equal((await school.saveGrouping({ name: `grammar ${stamp}` })).ok, false, 'names are unique, ignoring case');
		assert.equal((await school.saveGrouping({ id: added2.id, name: '' })).ok, false);
		assert.deepEqual(await school.saveGrouping({ id: added2.id, name: `Grammar & Logic ${stamp}` }), { ok: true, id: added2.id });
		const order = async () => (await school.listGroupings()).map((item) => item.id).filter((id) => [groups.cohorts, groups.math, added2.id].includes(id));
		assert.deepEqual(await order(), [groups.cohorts, groups.math, added2.id]);
		assert.deepEqual(await school.moveGrouping(added2.id, -1), { ok: true });
		assert.deepEqual(await order(), [groups.cohorts, added2.id, groups.math]);
		assert.deepEqual(await school.moveGrouping(groups.cohorts, -1), { ok: true }, 'first stays first');
		const usage = (await school.groupingUsage()).find((item) => item.id === groups.math);
		assert.deepEqual([usage.classes > 0, usage.years.includes(R0)], [true, true]);
		const inUse = await school.deleteGrouping(groups.math);
		assert.equal(inUse.ok, false);
		assert.match(inUse.error, /class/);
		const attendance = await school.deleteGrouping(groups.cohorts);
		assert.equal(attendance.ok, false);
		assert.deepEqual(await school.deleteGrouping(added2.id), { ok: true }, 'unused: deletable');
		assert.equal((await db()`select 1 from class_groupings where id = ${added2.id}`).length, 0);

		// ---- Gate sweep: with this year in Planning, no teacher, family or student path shows its classes.
		const current = school.schoolYearOf();
		const [saved] = await db()`select * from school_years where school_year = ${current}`;
		const cur = await klass(current, 'Current draft', { grouping: groups.cohorts, teacher: email('teacher'), grade: '3' });
		await db()`update classes set kind = 'homeroom' where id = ${cur}`;
		await db()`insert into class_students (class_id, child_id) values (${cur}, ${k5})`;
		const [enrolled] = await db()`select id from enrollments where child_id = ${k5} and school_year = ${current}`;
		if (!enrolled) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${k5}, ${current}, '3', 'enrolled')`;
		const subject = await school.saveCourse({ classId: cur, subject: 'Latin', teacherEmail: email('teacher'), grading: 'letter' });
		const today = school.chicagoToday();
		const homework = await school.saveCourseAssignment({ courseId: subject.id, title: 'Declensions', category: 'Homework', description: '', dueOn: today, points: '10', graded: true, published: true });
		const terms = await school.listTerms(current);
		const term = { ...terms[0], startsOn: '2000-01-01', endsOn: '2999-12-31' };
		const teacherViewer = { email: email('teacher'), admin: false, staff: true };
		const visible = async () => ({
			teaching: (await school.teachingFor(email('teacher'), false)).classes.length,
			canTeach: await school.canTeach(subject.id, email('teacher'), false),
			canSeeChild: await school.canSeeChild(k5, teacherViewer),
			childTeachers: (await school.childTeachers(k5)).length,
			homeroomTeacher: await school.homeroomTeacher(k5),
			staffRoster: (await school.staffRoster(email('teacher'))).students.find((row) => row.id === k5)?.homeroom ?? '',
			weekAgenda: (await school.weekAgenda(k5, today, today)).length,
			childGrades: (await school.childGrades(k5, term)).length,
			groups: (await school.listGroups()).some((group) => group.members.includes(email('teacher')) && group.key === 'auto:grade:3'),
			families: (await school.messageTargets(teacherViewer)).families.some((row) => row.key === `family:${ids.family}`),
		});
		try {
			await db()`insert into school_years (school_year, status) values (${current}, 'planning') on conflict (school_year) do update set status = 'planning'`;
			assert.deepEqual(await visible(), { teaching: 0, canTeach: false, canSeeChild: false, childTeachers: 0, homeroomTeacher: '', staffRoster: '', weekAgenda: 0, childGrades: 0, groups: false, families: false }, 'planning: hidden everywhere');
			assert.equal(await school.canTeach(subject.id, email('teacher'), true), true, 'admins still reach it');
			await db()`update school_years set status = 'official' where school_year = ${current}`;
			assert.deepEqual(await visible(), { teaching: 1, canTeach: true, canSeeChild: true, childTeachers: 1, homeroomTeacher: email('teacher'), staffRoster: `Current draft ${stamp}`, weekAgenda: 1, childGrades: 1, groups: true, families: true }, 'official: visible');
		} finally {
			await db()`delete from assignments where id = ${homework.id}`;
			if (saved) await db()`update school_years set status = ${saved.status}, primary_grouping_id = ${saved.primary_grouping_id} where school_year = ${current}`;
			else await db()`delete from school_years where school_year = ${current}`;
		}

		// ---- Zero emails from any of it.
		assert.equal(Number((await db()`select count(*)::int as n from email_log`)[0].n), emailsBefore, 'no email was attempted');
	} finally {
		await db()`delete from class_roster_events where child_id = any(${ids.kids}::uuid[])`;
		await db()`delete from classes where school_year = any(${years}) or id = any(${made}::uuid[])`;
		await db()`delete from enrollments where child_id = any(${ids.kids}::uuid[])`;
		await db()`delete from children where id = any(${ids.kids}::uuid[])`;
		await db()`delete from families where id in (${ids.family}, ${ids.teacher})`;
		await db()`delete from school_years where school_year = any(${years})`;
		await db()`delete from school_terms where school_year = any(${years})`;
		await db()`delete from class_groupings where id = any(${[groups.cohorts, groups.math, ...extraGroups]}::uuid[])`;
	}
});

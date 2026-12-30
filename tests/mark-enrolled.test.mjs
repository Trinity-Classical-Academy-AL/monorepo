import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Mark as enrolled (Families sheet / family page): a family already at the school
// moves from Prospects to Enrolled in one step, without emailing anyone.

const ADMIN = ['admin'];
const by = 'office@example.com';

async function school() {
	const mod = await import('@tca/school');
	await mod.dbReady();
	return mod;
}

async function makeFamily(sql, getFamily, name, email) {
	const id = randomUUID();
	await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${name}, ${email}, ${''}, ${''}, ${['prospect']})`;
	await getFamily(id); // mirrors the primary email into family_emails
	return id;
}

async function cleanup(sql, ids, emails) {
	for (const id of ids) {
		await sql`delete from applications where family_id = ${id}`;
		await sql`delete from families where id = ${id}`;
	}
	for (const email of emails) await sql`delete from email_log where recipient = ${email}`;
}

const emailsTo = async (sql, email) => (await sql`select count(*)::int as n from email_log where recipient = ${email}`)[0].n;
const allEmails = async (sql) => (await sql`select count(*)::int as n from email_log`)[0].n;

test('enrollmentGrade reads the grades applications use', async () => {
	const { enrollmentGrade } = await import('@tca/school');
	assert.equal(enrollmentGrade('Rising 6th'), '6');
	assert.equal(enrollmentGrade('Rising 2nd'), '2');
	assert.equal(enrollmentGrade('rising 1st'), '1');
	assert.equal(enrollmentGrade('Kindergarten'), 'K');
	assert.equal(enrollmentGrade('Rising K'), 'K');
	assert.equal(enrollmentGrade('Grade 3'), '3');
	assert.equal(enrollmentGrade('4th grade'), '4');
	assert.equal(enrollmentGrade('8'), '8');
	assert.equal(enrollmentGrade('Pre-K'), '');
	assert.equal(enrollmentGrade(''), '');
});

test('mark enrolled: a Vaughan-shaped prospect family moves to Enrolled with no email', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, schoolYearOf, enrollmentDraft, markFamilyEnrolled, listFamilyAccounts, listApplications, sessionAccess } = await school();
	const { buildDirectory } = await import('../portal/src/lib/pages/families.ts');
	const sql = db();
	const stamp = Date.now();
	const email = `vaughan-${stamp}@example.com`;
	const year = schoolYearOf();
	const family = await makeFamily(sql, getFamily, 'Charlie Vaughan', email);
	try {
		// Two prospective children from the application, an accepted Formaloo application, an "already a family" inquiry.
		const older = randomUUID(), younger = randomUUID(), app = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade, school_year, position) values
			(${older}, ${family}, 'prospective', ${'Avery Vaughan'}, ${'Rising 6th'}, ${year}, 0),
			(${younger}, ${family}, 'prospective', ${'Blake Vaughan'}, ${'Rising 2nd'}, ${year}, 1)`;
		const students = [{ name: 'Avery Vaughan', grade: 'Rising 6th', currentSchool: '', childId: older, schoolYear: year }, { name: 'Blake Vaughan', grade: 'Rising 2nd', currentSchool: '', childId: younger, schoolYear: year }];
		await sql`insert into applications (id, family_id, email, name, school_year, status, status_by_staff, students, source) values
			(${app}, ${family}, ${email}, ${'Charlie Vaughan'}, ${year}, 'accepted', true, ${sql.json(students)}, 'formaloo')`;
		const inquiry = { id: randomUUID(), email, name: 'Charlie Vaughan', phone: '', message: '', source: 'formaloo_interview', contactType: 'interview', externalSource: 'formaloo', status: 'contacted', details: {}, createdAt: new Date(stamp - 86400000).toISOString(), priorYear: true, alreadyFamily: true, contactedAt: null, contactedBy: null };
		const directoryRow = async () => buildDirectory(await listFamilyAccounts(), [inquiry], [], Date.now(), await listApplications()).find((row) => row.account?.id === family);

		// Before: stuck in Prospects (Accepted). already_family stays on the data (digest suppression); no badge shows for it.
		const before = await directoryRow();
		assert.equal(before.stage, 'accepted');
		assert.equal(before.alreadyFamily, true);
		assert.equal((await sessionAccess(family, email)).stage, 'prospective');

		// The sheet starts from their children with readable grades and this school year.
		const draft = await enrollmentDraft(family);
		assert.equal(draft.schoolYear, year);
		assert.deepEqual(draft.children.map((child) => [child.name, child.grade, child.enrolled]), [['Avery Vaughan', '6', false], ['Blake Vaughan', '2', false]]);

		const emailsBefore = await allEmails(sql);
		const outcome = await markFamilyEnrolled({ familyId: family, schoolYear: year, children: draft.children.map((child) => ({ id: child.id, grade: child.grade })), by, roles: ADMIN });
		assert.equal(outcome.ok, true, outcome.error);
		assert.equal(outcome.changed, true);
		assert.deepEqual(outcome.warnings, []);

		const enrollments = await sql`select c.name, e.school_year, e.grade, e.status from enrollments e join children c on c.id = e.child_id where c.family_id = ${family} order by c.name`;
		assert.deepEqual(enrollments.map((row) => [row.name, row.school_year, row.grade, row.status]), [['Avery Vaughan', year, '6', 'enrolled'], ['Blake Vaughan', year, '2', 'enrolled']]);
		const kids = await sql`select kind, grade from children where family_id = ${family} order by name`;
		assert.deepEqual(kids.map((row) => [row.kind, row.grade]), [['student', '6'], ['student', '2']]);
		assert.deepEqual((await sql`select roles from families where id = ${family}`)[0].roles, ['guardian']);
		const log = await sql`select by, note from family_activity where family_id = ${family}`;
		assert.equal(log.length, 1);
		assert.equal(log[0].by, by);
		assert.match(log[0].note, /^Marked enrolled for .+: Avery Vaughan \(grade 6\), Blake Vaughan \(grade 2\), by office@example\.com\. No email sent\.$/);

		// No email to the family, and none at all from this action.
		assert.equal(await emailsTo(sql, email), 0);
		assert.equal(await allEmails(sql), emailsBefore);

		// After: Enrolled in the directory and in their own portal session.
		const after = await directoryRow();
		assert.equal(after.stage, 'enrolled');
		assert.equal(after.account.enrolled, true, 'listFamilyAccounts reports enrolled children');
		const session = await sessionAccess(family, email);
		assert.equal(session.stage, 'enrolled');
		assert.ok(session.roles.includes('guardian'));

		// Idempotent: again changes nothing, logs nothing, emails nobody.
		const again = await markFamilyEnrolled({ familyId: family, schoolYear: year, children: draft.children.map((child) => ({ id: child.id, grade: child.grade })), by, roles: ADMIN });
		assert.equal(again.ok, true);
		assert.equal(again.changed, false);
		assert.equal((await sql`select count(*)::int as n from enrollments e join children c on c.id = e.child_id where c.family_id = ${family}`)[0].n, 2);
		assert.equal((await sql`select count(*)::int as n from family_activity where family_id = ${family}`)[0].n, 1);
		assert.equal(await allEmails(sql), emailsBefore);
		assert.equal((await enrollmentDraft(family)).children.every((child) => child.enrolled), true);
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('mark enrolled: a family with no children adds one in the same form', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, schoolYearOf, shiftSchoolYear, enrollmentDraft, markFamilyEnrolled, sessionAccess } = await school();
	const sql = db();
	const email = `nokids-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Nora Kidless', email);
	try {
		assert.deepEqual((await enrollmentDraft(family)).children, []);
		const none = await markFamilyEnrolled({ familyId: family, schoolYear: schoolYearOf(), children: [], added: [{ name: '', grade: '' }], by, roles: ADMIN });
		assert.equal(none.ok, false);
		assert.match(none.error, /at least one child/);
		const noGrade = await markFamilyEnrolled({ familyId: family, schoolYear: schoolYearOf(), children: [], added: [{ name: 'Sam Kidless', grade: '' }], by, roles: ADMIN });
		assert.equal(noGrade.ok, false);
		assert.match(noGrade.error, /Choose a grade for Sam Kidless/);
		const badYear = await markFamilyEnrolled({ familyId: family, schoolYear: '2001–02', children: [], added: [{ name: 'Sam Kidless', grade: 'K' }], by, roles: ADMIN });
		assert.equal(badYear.ok, false);
		assert.equal((await sql`select count(*)::int as n from children where family_id = ${family}`)[0].n, 0, 'errors write nothing');

		// Next school year is offered too (a family starting in the fall).
		const next = shiftSchoolYear(schoolYearOf(), 1);
		const outcome = await markFamilyEnrolled({ familyId: family, schoolYear: next, children: [], added: [{ name: 'Sam Kidless', grade: 'k' }], by, roles: ADMIN });
		assert.equal(outcome.ok, true, outcome.error);
		const [child] = await sql`select c.kind, c.name, c.grade, e.school_year, e.status from children c join enrollments e on e.child_id = c.id where c.family_id = ${family}`;
		assert.deepEqual([child.kind, child.name, child.grade, child.school_year, child.status], ['student', 'Sam Kidless', 'K', next, 'enrolled']);
		assert.equal((await sessionAccess(family, email)).stage, 'enrolled');
		// The same name again doesn't add a twin.
		await markFamilyEnrolled({ familyId: family, schoolYear: next, children: [], added: [{ name: 'sam kidless', grade: 'K' }], by, roles: ADMIN });
		assert.equal((await sql`select count(*)::int as n from children where family_id = ${family}`)[0].n, 1);
		assert.equal(await emailsTo(sql, email), 0);
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('mark enrolled: admins only, and only this family’s children', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, schoolYearOf, markFamilyEnrolled } = await school();
	const sql = db();
	const stamp = Date.now();
	const email = `authz-${stamp}@example.com`, otherEmail = `authz-other-${stamp}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Ari Authz', email);
	const other = await makeFamily(sql, getFamily, 'Oli Other', otherEmail);
	try {
		const kid = randomUUID(), theirs = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade) values (${kid}, ${family}, 'prospective', ${'Ari Junior'}, ${'3'}), (${theirs}, ${other}, 'prospective', ${'Oli Junior'}, ${'4'})`;
		for (const roles of [[], ['guardian'], ['prospect'], ['staff'], ['finance']]) {
			const denied = await markFamilyEnrolled({ familyId: family, schoolYear: schoolYearOf(), children: [{ id: kid, grade: '3' }], by, roles });
			assert.equal(denied.ok, false, `roles ${roles.join(',') || 'none'}`);
			assert.match(denied.error, /Only admins/);
		}
		const foreign = await markFamilyEnrolled({ familyId: family, schoolYear: schoolYearOf(), children: [{ id: theirs, grade: '4' }], by, roles: ADMIN });
		assert.equal(foreign.ok, false, 'another family’s child is refused');
		assert.equal((await sql`select count(*)::int as n from enrollments where child_id in (${kid}, ${theirs})`)[0].n, 0);
		assert.deepEqual((await sql`select roles from families where id = ${family}`)[0].roles, ['prospect']);
		assert.equal((await sql`select count(*)::int as n from family_activity where family_id = ${family}`)[0].n, 0);
		const missing = await markFamilyEnrolled({ familyId: randomUUID(), schoolYear: schoolYearOf(), children: [], added: [{ name: 'X Y', grade: '1' }], by, roles: ADMIN });
		assert.equal(missing.ok, false);
	} finally {
		await cleanup(sql, [family, other], [email, otherEmail]);
	}
});

test('mark enrolled: a full grade warns instead of blocking; the per-child path still emails', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, schoolYearOf, shiftSchoolYear, gradeSeats, saveGradeSeats, markFamilyEnrolled, setChildEnrollment } = await school();
	const sql = db();
	const stamp = Date.now();
	const next = shiftSchoolYear(schoolYearOf(), 1);
	const email = `full-${stamp}@example.com`, appEmail = `perchild-${stamp}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Fay Full', email);
	const applicant = await makeFamily(sql, getFamily, 'Pia Perchild', appEmail);
	const seats = await gradeSeats(next);
	try {
		// Grade 7 next year: 1 seat, already taken.
		const seated = randomUUID(), kid = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade) values (${seated}, ${applicant}, 'student', ${'Seat Taker'}, ${'7'}), (${kid}, ${family}, 'prospective', ${'Fay Junior'}, ${'Rising 7th'})`;
		await sql`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${seated}, ${next}, '7', 'enrolled')`;
		await saveGradeSeats(next, { ...Object.fromEntries(Object.entries(seats).map(([key, value]) => [key, String(value)])), 7: '1' });
		const outcome = await markFamilyEnrolled({ familyId: family, schoolYear: next, children: [{ id: kid, grade: '7' }], by, roles: ADMIN });
		assert.equal(outcome.ok, true, outcome.error);
		assert.deepEqual(outcome.warnings, ['Grade 7 is now over its 1 seats.']);
		assert.equal((await sql`select status from enrollments where child_id = ${kid}`)[0].status, 'enrolled');
		assert.equal(await emailsTo(sql, email), 0);

		// setChildEnrollment shares the write but keeps its email (the Applications page path).
		const younger = randomUUID(), app = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade) values (${younger}, ${applicant}, 'prospective', ${'Pip Perchild'}, ${'2'})`;
		await sql`insert into applications (id, family_id, email, name, school_year, status, students) values (${app}, ${applicant}, ${appEmail}, ${'Pia Perchild'}, ${next}, 'accepted', ${sql.json([{ name: 'Pip Perchild', grade: '2', currentSchool: '', childId: younger, schoolYear: next }])})`;
		assert.deepEqual(await setChildEnrollment({ applicationId: app, childId: younger, status: 'enrolled', by }), { ok: true });
		assert.equal((await sql`select count(*)::int as n from email_log where recipient = ${appEmail} and template = 'enrollment.enrolled'`)[0].n, 1);
		assert.equal((await sql`select kind from children where id = ${younger}`)[0].kind, 'student');
		assert.deepEqual(await setChildEnrollment({ applicationId: app, childId: younger, status: 'enrolled', by }), { ok: true });
		assert.equal((await sql`select count(*)::int as n from email_log where recipient = ${appEmail} and template = 'enrollment.enrolled'`)[0].n, 1, 'same status again sends nothing');
	} finally {
		await sql`insert into settings (key, value) values (${`seats:${next}`}, ${sql.json(seats)}) on conflict (key) do update set value = excluded.value`;
		await cleanup(sql, [family, applicant], [email, appEmail]);
	}
});

test('mark enrolled: wired into the Families sheet and family page with CSRF and the admin gate', async () => {
	const { readFileSync } = await import('node:fs');
	const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
	const families = read('portal/src/lib/pages/families.ts');
	assert.match(families, /'mark-enrolled': async/);
	assert.match(families, /roles: Astro\.locals\.roles/);
	assert.match(families, /runActions\(Astro/, 'actions check CSRF');
	assert.match(read('portal/src/lib/pages/family.ts'), /'mark-enrolled': async/);
	assert.doesNotMatch(read('portal/src/lib/pages/family.ts'), /grantRoles/, 'the roles-only enroll is gone');
	assert.match(read('portal/src/middleware.ts'), /path\.startsWith\('\/admin'\) && !adminSession/);
	// The family page keeps its Mark as enrolled sheet; the Families sheet enrolls a child from its one child form (Status: Enrolled).
	const sheet = read('portal/src/components/pages/families/EnrollSheet.astro');
	assert.match(sheet, /name="csrf"/);
	assert.match(sheet, /No email is sent to the family\./);
	assert.match(families, /'enroll-child': async/);
	assert.match(families, /export async function enrollChildFrom[\s\S]*?markFamilyEnrolled\(/);
	const form = read('portal/src/components/pages/families/ChildForm.astro');
	assert.match(form, /No email is sent to the family\./);
	assert.match(read('portal/src/components/pages/families/ChildFields.astro'), /name="action" value="enroll-child"/);
	assert.match(read('portal/src/components/pages/families/FamilySheet.astro'), /<ChildForm [^>]*enrolled=\{childEnrolling\}/);
});

test('no "Already a family" badge in the UI; enrolling is a child’s Status on the Children row', async () => {
	const { readFileSync } = await import('node:fs');
	const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
	for (const path of ['portal/src/components/pages/families/FamilySheet.astro', 'portal/src/components/pages/families/FamilyTable.astro', 'portal/src/pages/admin/applications.astro', 'portal/src/pages/admin/families/[id].astro']) {
		assert.doesNotMatch(read(path), /Already a family/i, path);
	}
	const sheet = read('portal/src/components/pages/families/FamilySheet.astro');
	// Enrolling is per child: a Status on the Children row's child form, no separate Enroll children link.
	assert.doesNotMatch(sheet, />Enroll children<\/a>/);
	// Mark as enrolled (?enroll=1) opens the same child form, stacked over the family's sheet.
	assert.match(sheet, /<StackSheet[^>]*enroll: '1'/);
	assert.match(read('portal/public/css/portal.css'), /\.kv dd\.kv-flow\{[^}]*flex-wrap:wrap/);
});

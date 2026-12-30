import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Add child (family page / Families sheet): staff enter a prospective family's
// children by hand, edit or remove them, and Mark as enrolled picks them up.
// None of it ever emails anyone.

const ADMIN = ['admin'];
const by = 'office@example.com';

async function school() {
	const mod = await import('@tca/school');
	await mod.dbReady();
	return mod;
}

async function makeFamily(sql, getFamily, name, email, roles = ['prospect']) {
	const id = randomUUID();
	await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${name}, ${email}, ${''}, ${''}, ${roles})`;
	await getFamily(id);
	return id;
}

async function cleanup(sql, ids, emails) {
	for (const id of ids) {
		await sql`delete from applications where family_id = ${id}`;
		await sql`delete from families where id = ${id}`;
	}
	for (const email of emails) await sql`delete from email_log where recipient = ${email}`;
}

const allEmails = async (sql) => (await sql`select count(*)::int as n from email_log`)[0].n;
const kidsOf = async (sql, family) => (await sql`select id, kind, name, grade, school_year from children where family_id = ${family} order by position, name`).map((row) => ({ ...row, id: String(row.id) }));
// Everything Add child must leave alone: enrollments, the family's roles and stage, email.
async function sideEffects(sql, sessionAccess, family, email) {
	const [row] = await sql`select
		(select count(*)::int from enrollments e join children c on c.id = e.child_id where c.family_id = ${family}) as enrollments,
		(select count(*)::int from enrollments) as all_enrollments,
		(select roles from families where id = ${family}) as roles,
		(select count(*)::int from email_log) as emails`;
	return { enrollments: row.enrollments, allEnrollments: row.all_enrollments, roles: row.roles, emails: row.emails, stage: (await sessionAccess(family, email)).stage };
}
const activityOf = async (sql, family) => (await sql`select by, note from family_activity where family_id = ${family} order by at, id`).map((row) => row.note);

test('add child: add, edit and remove touch only the prospective children row: no enrollment, no role or stage change, no email', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, saveProspectChild, removeProspectChild, listProspectChildren, sessionAccess } = await school();
	const sql = db();
	const email = `addchild-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Tess Taylor', email);
	const [next, current] = prospectChildYears();
	try {
		const before = await sideEffects(sql, sessionAccess, family, email);
		assert.deepEqual({ ...before, allEnrollments: 0, emails: 0 }, { enrollments: 0, allEnrollments: 0, roles: ['prospect'], emails: 0, stage: 'visitor' });
		const unchanged = async (step) => assert.deepEqual(await sideEffects(sql, sessionAccess, family, email), before, `${step}: no enrollment, role, stage or email change`);
		const emailsBefore = before.emails;
		const added = await saveProspectChild({ familyId: family, name: '  Avery   Taylor ', grade: 'Rising 6th', schoolYear: next, by, roles: ADMIN });
		assert.equal(added.ok, true, added.error);
		// Exactly one new row: a prospective child with the cleaned name, the read grade and the year.
		assert.deepEqual((await kidsOf(sql, family)).map((kid) => [kid.id, kid.kind, kid.name, kid.grade, kid.school_year]), [[added.id, 'prospective', 'Avery Taylor', '6', next]]);
		await unchanged('add');
		const second = await saveProspectChild({ familyId: family, name: 'Blake', grade: 'k', schoolYear: current, by, roles: ADMIN });
		assert.equal(second.ok, true, second.error);
		assert.deepEqual((await kidsOf(sql, family)).map((kid) => [kid.kind, kid.name, kid.grade, kid.school_year]), [['prospective', 'Avery Taylor', '6', next], ['prospective', 'Blake', 'K', current]]);
		// Shown in the Children panel and the Families sheet's list.
		assert.deepEqual((await listProspectChildren(family)).children.map((kid) => [kid.firstName, kid.grade]), [['Avery Taylor', '6'], ['Blake', 'K']]);

		// Edit: name, grade, year.
		const edited = await saveProspectChild({ familyId: family, id: second.id, name: 'Blake Taylor', grade: '1', schoolYear: next, by, roles: ADMIN });
		assert.equal(edited.ok, true, edited.error);
		assert.equal(edited.changed, true);
		const same = await saveProspectChild({ familyId: family, id: second.id, name: 'Blake Taylor', grade: '1', schoolYear: next, by, roles: ADMIN });
		assert.equal(same.changed, false, 'saving unchanged logs nothing');
		assert.deepEqual((await kidsOf(sql, family)).at(-1), { id: second.id, kind: 'prospective', name: 'Blake Taylor', grade: '1', school_year: next });
		assert.equal((await kidsOf(sql, family)).length, 2, 'edit updates in place, adds no row');
		await unchanged('edit');

		// Remove.
		assert.deepEqual(await removeProspectChild({ familyId: family, id: second.id, by, roles: ADMIN }), { ok: true });
		assert.deepEqual((await kidsOf(sql, family)).map((kid) => kid.name), ['Avery Taylor']);
		await unchanged('remove');

		assert.deepEqual(await activityOf(sql, family), [
			`Added child Avery Taylor (grade 6, ${next}). No email sent.`,
			`Added child Blake (Kindergarten, ${current}). No email sent.`,
			`Changed child Blake (Kindergarten, ${current}) to Blake Taylor (grade 1, ${next}). No email sent.`,
			`Removed child Blake Taylor (grade 1, ${next}). No email sent.`,
		]);
		assert.equal((await sql`select count(*)::int as n from family_activity where family_id = ${family} and by <> ${by}`)[0].n, 0);
		assert.equal(await allEmails(sql), emailsBefore, 'adding, editing and removing a child sends no email');
		assert.deepEqual((await sql`select roles from families where id = ${family}`)[0].roles, ['prospect'], 'still a prospect');
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('add child: validation errors write nothing', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, saveProspectChild, removeProspectChild } = await school();
	const sql = db();
	const email = `childval-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Val Idate', email);
	const [next] = prospectChildYears();
	try {
		const emailsBefore = await allEmails(sql);
		const cases = [
			[{ name: '   ', grade: '3', schoolYear: next }, /first name/],
			[{ name: 'Vi Idate', grade: '', schoolYear: next }, /Choose a grade for Vi Idate/],
			[{ name: 'Vi Idate', grade: 'Pre-K', schoolYear: next }, /Choose a grade/],
			[{ name: 'Vi Idate', grade: 'Grade 14', schoolYear: next }, /Choose a grade/],
			[{ name: 'Vi Idate', grade: '3', schoolYear: '2001–02' }, /Choose a school year/],
			[{ name: 'Vi Idate', grade: '3', schoolYear: '' }, /Choose a school year/],
		];
		for (const [fields, error] of cases) {
			const outcome = await saveProspectChild({ familyId: family, ...fields, by, roles: ADMIN });
			assert.equal(outcome.ok, false, JSON.stringify(fields));
			assert.match(outcome.error, error);
		}
		assert.equal((await kidsOf(sql, family)).length, 0, 'errors write nothing');

		// No twins: the same name (any case or spacing) is refused, on add and on rename.
		const vi = await saveProspectChild({ familyId: family, name: 'Vi Idate', grade: '3', schoolYear: next, by, roles: ADMIN });
		assert.equal(vi.ok, true);
		const twin = await saveProspectChild({ familyId: family, name: ' vi  idate ', grade: '4', schoolYear: next, by, roles: ADMIN });
		assert.equal(twin.ok, false);
		assert.match(twin.error, /already on this family/);
		const other = await saveProspectChild({ familyId: family, name: 'Wren Idate', grade: '1', schoolYear: next, by, roles: ADMIN });
		const rename = await saveProspectChild({ familyId: family, id: other.id, name: 'VI IDATE', grade: '1', schoolYear: next, by, roles: ADMIN });
		assert.equal(rename.ok, false);
		assert.equal((await kidsOf(sql, family)).length, 2);

		// Unknown ids are refused.
		const ghost = await saveProspectChild({ familyId: family, id: randomUUID(), name: 'Ghost', grade: '2', schoolYear: next, by, roles: ADMIN });
		assert.equal(ghost.ok, false);
		assert.equal((await removeProspectChild({ familyId: family, id: randomUUID(), by, roles: ADMIN })).ok, false);
		assert.equal(await allEmails(sql), emailsBefore);
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('add child: admins only, this family only, prospective families and children only', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, saveProspectChild, removeProspectChild } = await school();
	const sql = db();
	const stamp = Date.now();
	const email = `childauth-${stamp}@example.com`, otherEmail = `childauth-o-${stamp}@example.com`, enrolledEmail = `childauth-e-${stamp}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Ari Authz', email);
	const other = await makeFamily(sql, getFamily, 'Oli Other', otherEmail);
	const enrolled = await makeFamily(sql, getFamily, 'Eli Enrolled', enrolledEmail, ['guardian']);
	const [next] = prospectChildYears();
	try {
		const emailsBefore = await allEmails(sql);
		const kid = randomUUID(), theirs = randomUUID(), student = randomUUID(), olderStudent = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade, school_year) values
			(${kid}, ${family}, 'prospective', ${'Ari Junior'}, ${'3'}, ${next}), (${theirs}, ${other}, 'prospective', ${'Oli Junior'}, ${'4'}, ${next}),
			(${student}, ${enrolled}, 'student', ${'Eli Junior'}, ${'5'}, ${next}), (${olderStudent}, ${family}, 'student', ${'Ari Senior'}, ${'7'}, ${next})`;
		for (const roles of [[], ['guardian'], ['prospect'], ['staff'], ['finance']]) {
			const denied = await saveProspectChild({ familyId: family, name: 'New Kid', grade: '2', schoolYear: next, by, roles });
			assert.equal(denied.ok, false, `roles ${roles.join(',') || 'none'}`);
			assert.match(denied.error, /Only admins/);
			assert.match((await removeProspectChild({ familyId: family, id: kid, by, roles })).error, /Only admins/);
		}
		// Another family's child can't be edited or removed through this family.
		assert.equal((await saveProspectChild({ familyId: family, id: theirs, name: 'Hijack', grade: '4', schoolYear: next, by, roles: ADMIN })).ok, false);
		assert.equal((await removeProspectChild({ familyId: family, id: theirs, by, roles: ADMIN })).ok, false);
		// A student isn't edited or removed here (that's Add student on an enrolled family).
		assert.equal((await saveProspectChild({ familyId: family, id: olderStudent, name: 'Ari Senior', grade: '8', schoolYear: next, by, roles: ADMIN })).ok, false);
		assert.equal((await removeProspectChild({ familyId: family, id: olderStudent, by, roles: ADMIN })).ok, false);
		// Enrolled families add students instead.
		const onEnrolled = await saveProspectChild({ familyId: enrolled, name: 'Eli Younger', grade: '1', schoolYear: next, by, roles: ADMIN });
		assert.equal(onEnrolled.ok, false);
		assert.match(onEnrolled.error, /Add a student instead/);
		assert.equal((await saveProspectChild({ familyId: randomUUID(), name: 'No Family', grade: '1', schoolYear: next, by, roles: ADMIN })).ok, false);

		assert.deepEqual((await sql`select name from children where id in (${kid}, ${theirs}, ${student}, ${olderStudent}) order by name`).map((row) => row.name), ['Ari Junior', 'Ari Senior', 'Eli Junior', 'Oli Junior']);
		assert.equal((await sql`select count(*)::int as n from children where family_id in (${family}, ${other}, ${enrolled})`)[0].n, 4);
		assert.equal((await sql`select count(*)::int as n from family_activity where family_id in (${family}, ${other}, ${enrolled})`)[0].n, 0);
		assert.equal(await allEmails(sql), emailsBefore);
	} finally {
		await cleanup(sql, [family, other, enrolled], [email, otherEmail, enrolledEmail]);
	}
});

test('remove child: refused with a clear error when the child is on an application', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, saveProspectChild, removeProspectChild, sessionAccess } = await school();
	const sql = db();
	const email = `childapp-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Ada Applied', email);
	const [next] = prospectChildYears();
	try {
		const listed = randomUUID(), linked = randomUUID(), app = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade, school_year) values
			(${listed}, ${family}, 'prospective', ${'Ada Junior'}, ${'Rising 2nd'}, ${next}), (${linked}, ${family}, 'prospective', ${'Abe Junior'}, ${'3'}, ${next})`;
		// One child listed in the application's students, one linked by applications.child_id.
		await sql`insert into applications (id, family_id, email, name, school_year, status, students, child_id) values
			(${app}, ${family}, ${email}, ${'Ada Applied'}, ${next}, 'interview', ${sql.json([{ name: 'Ada Junior', grade: 'Rising 2nd', currentSchool: '', childId: listed, schoolYear: next }])}, ${linked})`;
		const before = await sideEffects(sql, sessionAccess, family, email);
		for (const [id, name] of [[listed, 'Ada Junior'], [linked, 'Abe Junior']]) {
			const refused = await removeProspectChild({ familyId: family, id, by, roles: ADMIN });
			assert.equal(refused.ok, false, name);
			assert.equal(refused.error, `Can’t remove ${name}: they’re on the family’s ${next} application. Remove them from it on the Applications page instead.`);
		}
		assert.equal((await kidsOf(sql, family)).length, 2, 'nothing removed');
		assert.deepEqual(await activityOf(sql, family), [], 'nothing logged');
		assert.deepEqual(await sideEffects(sql, sessionAccess, family, email), before);
		// Editing still works (fix a typo, set a readable grade).
		const fixed = await saveProspectChild({ familyId: family, id: listed, name: 'Ada Junior', grade: 'Rising 2nd', schoolYear: next, by, roles: ADMIN });
		assert.equal(fixed.ok, true, fixed.error);
		assert.equal((await kidsOf(sql, family)).find((kid) => kid.id === listed).grade, '2');
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('remove child: refused with a clear error when the child has an enrollment record', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, removeProspectChild, sessionAccess } = await school();
	const sql = db();
	const email = `childenr-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Eve Enrolling', email);
	const [next] = prospectChildYears();
	try {
		const kid = randomUUID();
		await sql`insert into children (id, family_id, kind, name, grade, school_year) values (${kid}, ${family}, 'prospective', ${'Eve Junior'}, ${'4'}, ${next})`;
		await sql`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kid}, ${next}, '4', 'pending')`;
		const before = await sideEffects(sql, sessionAccess, family, email);
		const refused = await removeProspectChild({ familyId: family, id: kid, by, roles: ADMIN });
		assert.equal(refused.ok, false);
		assert.equal(refused.error, `Can’t remove Eve Junior: they have a ${next} enrollment record (pending). Change it on the Applications page instead.`);
		assert.equal((await kidsOf(sql, family)).length, 1, 'nothing removed');
		assert.equal((await sql`select count(*)::int as n from enrollments where child_id = ${kid}`)[0].n, 1, 'enrollment kept');
		assert.deepEqual(await activityOf(sql, family), []);
		assert.deepEqual(await sideEffects(sql, sessionAccess, family, email), before);
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('add child: a hand-added child flows into Mark as enrolled with no twin and no email', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, saveProspectChild, enrollmentDraft, markFamilyEnrolled, listStudents, listProspectChildren, sessionAccess } = await school();
	const sql = db();
	const email = `childenroll-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Mia Michelle', email);
	const [next] = prospectChildYears();
	try {
		const emailsBefore = await allEmails(sql);
		const one = await saveProspectChild({ familyId: family, name: 'Nell Michelle', grade: '4', schoolYear: next, by, roles: ADMIN });
		const two = await saveProspectChild({ familyId: family, name: 'Ollie Michelle', grade: 'K', schoolYear: next, by, roles: ADMIN });
		assert.ok(one.ok && two.ok);

		// The enroll sheet starts from them, with their grades.
		const draft = await enrollmentDraft(family);
		assert.deepEqual(draft.children.map((kid) => [kid.id, kid.name, kid.grade, kid.enrolled]), [[one.id, 'Nell Michelle', '4', false], [two.id, 'Ollie Michelle', 'K', false]]);

		// Enrolling them, plus the same name typed again in "Add another child", makes no twin.
		const outcome = await markFamilyEnrolled({ familyId: family, schoolYear: next, children: draft.children.map((kid) => ({ id: kid.id, grade: kid.grade })), added: [{ name: 'nell michelle', grade: '4' }], by, roles: ADMIN });
		assert.equal(outcome.ok, true, outcome.error);
		const kids = await kidsOf(sql, family);
		assert.deepEqual(kids.map((kid) => [kid.id, kid.kind, kid.name, kid.grade, kid.school_year]), [[one.id, 'student', 'Nell Michelle', '4', next], [two.id, 'student', 'Ollie Michelle', 'K', next]]);
		assert.deepEqual((await sql`select c.name, e.grade, e.status from enrollments e join children c on c.id = e.child_id where c.family_id = ${family} order by c.position`).map((row) => [row.name, row.grade, row.status]), [['Nell Michelle', '4', 'enrolled'], ['Ollie Michelle', 'K', 'enrolled']]);

		// Afterwards: Students on the enrolled family, none left as prospective children.
		assert.deepEqual((await listStudents(family)).map((student) => student.name).sort(), ['Nell Michelle', 'Ollie Michelle']);
		assert.deepEqual((await listProspectChildren(family)).children, []);
		assert.equal((await sessionAccess(family, email)).stage, 'enrolled');
		// The enrolled family's children can't be changed through Add child any more.
		assert.equal((await saveProspectChild({ familyId: family, id: one.id, name: 'Nell M', grade: '4', schoolYear: next, by, roles: ADMIN })).ok, false);
		assert.equal(await allEmails(sql), emailsBefore, 'no email from adding or enrolling');
	} finally {
		await cleanup(sql, [family], [email]);
	}
});

test('add child: wired into the family page and Families sheet with CSRF, the admin gate and no email', async () => {
	const { readFileSync } = await import('node:fs');
	const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
	const page = read('portal/src/pages/admin/families/[id].astro');
	assert.match(page, /\?sheet=child`}>Add child<\/a>/, 'Add child on a prospective family’s Children panel');
	assert.match(page, /\?child=\$\{child\.id\}/, 'each child opens its edit sheet');
	assert.match(page, /<ChildSheet /);
	for (const loader of ['portal/src/lib/pages/family.ts', 'portal/src/lib/pages/families.ts']) {
		const source = read(loader);
		assert.match(source, /runActions\(Astro/, `${loader}: actions check CSRF`);
		assert.match(source, /\tchild: async/, loader);
		assert.match(source, /'remove-child': async/, loader);
	}
	assert.match(read('portal/src/lib/pages/families.ts'), /roles: Astro\.locals\.roles/);
	// The fields (and the confirmed remove form) are shared by the family page's sheet and the Families sheet's inline form.
	const fields = read('portal/src/components/pages/families/ChildFields.astro');
	assert.match(fields, /name="csrf"/);
	assert.match(fields, /data-confirm=\{`Remove /, 'remove asks first');
	for (const path of ['ChildSheet.astro', 'ChildForm.astro']) {
		const form = read(`portal/src/components/pages/families/${path}`);
		assert.match(form, /<ChildFields part="fields" /, path);
		assert.match(form, /<ChildFields part="remove" /, path);
		assert.match(form, /This records a prospective child on the family\. It does not enroll them or send any email\./, path);
	}
	const familySheet = read('portal/src/components/pages/families/FamilySheet.astro');
	// The Families sheet adds and edits a child in place, under its Children row (?child=new|<id>), for admins only.
	assert.match(familySheet, /child: 'new' \}\)\}>Add child<\/a>/);
	assert.match(familySheet, /<ChildForm /);
	assert.doesNotMatch(familySheet, /<ChildSheet /);
	assert.match(familySheet, /const editingChild = canEnroll \? childSheet : null/);
	// The library never reaches for email.
	const lib = read('packages/school/src/applications.ts');
	const body = lib.slice(lib.indexOf('export async function saveProspectChild'), lib.indexOf('/** Enrollment status per child and school year'));
	assert.ok(body.length > 0);
	assert.doesNotMatch(body, /sendTemplate|sendEmail|notifyStaff|routeEmail|writeEnrollment/);
	// Only children rows (and the activity log) are written: never enrollments or the family's roles.
	assert.doesNotMatch(body, /insert into enrollments|update enrollments|delete from enrollments|update families|roles =/);
	assert.deepEqual([...body.matchAll(/(insert into|update|delete from) (\w+)/g)].map((match) => match[2]).sort(), ['children', 'children', 'children']);
});

test('child status: the Families sheet’s Children row summary, and the form’s starting year when enrolling', async () => {
	const { childStatus, childSheetView } = await import('../portal/src/lib/pages/families.ts');
	assert.equal(childStatus({ grade: '4', schoolYear: '2026–27', enrolled: true }), 'Grade 4 · Enrolled 2026–27');
	assert.equal(childStatus({ grade: 'Rising K', schoolYear: '2027–28', enrolled: false }), 'Kindergarten · Prospective 2027–28');
	// A sentence typed in as a grade is left off; a missing year leaves just the status.
	assert.equal(childStatus({ grade: 'Homeschooling kindergarten, but…', schoolYear: '', enrolled: false }), 'Prospective');
	const years = ['2027–28', '2026–27'];
	const kid = { id: 'k1', firstName: 'Sky Addchild', grade: 'Rising 3rd', schoolYear: '2024–25' };
	// Prospective keeps the child's own (past) year on the list; enrolling starts from this school year.
	assert.deepEqual([childSheetView(kid, null, years).schoolYear, childSheetView(kid, null, years, true).schoolYear], ['2024–25', '2026–27']);
	assert.equal(childSheetView(null, null, years, true).schoolYear, '2027–28', 'a new child: next year, either way');
	assert.equal(childSheetView(kid, { id: 'k1', first: 'Sky', last: '', grade: '3', schoolYear: '2024–25' }, years, true).schoolYear, '2024–25', 'what was typed wins');
	assert.deepEqual([childSheetView(kid, null, years).first, childSheetView(kid, null, years).last, childSheetView(kid, null, years).grade], ['Sky', 'Addchild', '3']);
});

test('enroll child: the child form with Status Enrolled enrolls that one child (and the family), saves what was typed, no email', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears, saveProspectChild, listProspectChildren } = await school();
	const { enrollChildFrom } = await import('../portal/src/lib/pages/families.ts');
	const sql = db();
	const email = `enrollchild-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Wren Ellis', email);
	const [next, current] = prospectChildYears();
	const astro = (roles) => ({ locals: { roles } });
	const form = (fields) => { const data = new FormData(); for (const [key, value] of Object.entries({ family, ...fields })) data.set(key, value); return data; };
	try {
		const emailsBefore = await allEmails(sql);
		const sky = await saveProspectChild({ familyId: family, name: 'Sky Ellis', grade: '3', schoolYear: next, by, roles: ADMIN });
		const rue = await saveProspectChild({ familyId: family, name: 'Rue Ellis', grade: 'K', schoolYear: next, by, roles: ADMIN });
		assert.equal(sky.ok && rue.ok, true);
		// Not an admin, or a year enrolling can't take: nothing changes.
		assert.equal((await enrollChildFrom(astro(['board']), form({ id: sky.id, first: 'Sky', last: 'Ellis', grade: '3', year: current }), by)).ok, false);
		assert.equal((await enrollChildFrom(astro(ADMIN), form({ first: 'New', last: 'Kid', grade: '2', year: '2019–20' }), by)).ok, false);
		assert.equal((await sql`select count(*)::int as n from enrollments e join children c on c.id = e.child_id where c.family_id = ${family}`)[0].n, 0);
		// Sky, with the grade fixed in the form, for this school year.
		const outcome = await enrollChildFrom(astro(ADMIN), form({ id: sky.id, first: 'Sky', last: 'Ellis', grade: '4', year: current }), by);
		assert.equal(outcome.ok, true, outcome.error);
		const kids = await kidsOf(sql, family);
		assert.deepEqual(kids.map((kid) => [kid.name, kid.kind, kid.grade, kid.school_year]), [['Sky Ellis', 'student', '4', current], ['Rue Ellis', 'prospective', 'K', next]]);
		assert.deepEqual((await sql`select c.name, e.grade, e.school_year, e.status from enrollments e join children c on c.id = e.child_id where c.family_id = ${family}`).map((row) => [row.name, row.grade, row.school_year, row.status]), [['Sky Ellis', '4', current, 'enrolled']]);
		assert.ok((await sql`select roles from families where id = ${family}`)[0].roles.includes('guardian'), 'the family is enrolled');
		assert.deepEqual((await listProspectChildren(family)).children.map((kid) => kid.firstName), ['Rue Ellis'], 'the sibling stays prospective');
		assert.equal(await allEmails(sql), emailsBefore, 'no email');
	} finally {
		await sql`delete from enrollments where child_id in (select id from children where family_id = ${family})`;
		await cleanup(sql, [family], [email]);
	}
});

test('enroll child: a new child added with Status Enrolled becomes a student, no twin', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, getFamily, prospectChildYears } = await school();
	const { enrollChildFrom } = await import('../portal/src/lib/pages/families.ts');
	const sql = db();
	const email = `enrollnew-${Date.now()}@example.com`;
	const family = await makeFamily(sql, getFamily, 'Ash Moss', email);
	const [, current] = prospectChildYears();
	const data = new FormData();
	for (const [key, value] of Object.entries({ family, first: 'Lark', last: 'Moss', grade: 'K', year: current })) data.set(key, value);
	try {
		const outcome = await enrollChildFrom({ locals: { roles: ADMIN } }, data, by);
		assert.equal(outcome.ok, true, outcome.error);
		assert.deepEqual((await kidsOf(sql, family)).map((kid) => [kid.name, kid.kind, kid.grade, kid.school_year]), [['Lark Moss', 'student', 'K', current]]);
	} finally {
		await sql`delete from enrollments where child_id in (select id from children where family_id = ${family})`;
		await cleanup(sql, [family], [email]);
	}
});

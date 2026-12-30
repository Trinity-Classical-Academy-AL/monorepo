import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
	canSee, inReadingList, visibilityLabel, categoryLabel, categoryValue, formatTag, DOC_CATEGORIES, VISIBILITY_OPTIONS,
	isStaffOnly, readersSentence, publishSentence, emailChoiceLabel, recipientsPhrase, pickRecipients, recipientCount, pageAudience, fileAudience, ADMINS_SEE_EVERYTHING,
} from '../packages/school/src/document-access.ts';

// One rule for written documents (pages) and uploaded files: every role × every stored visibility.
const FAMILY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const viewers = {
	signedOut: null,
	prospect: { id: FAMILY, roles: ['prospect'], grades: ['3'] },
	applicant: { id: FAMILY, roles: ['prospect'], grades: [] },
	guardian: { id: FAMILY, roles: ['guardian'], grades: ['3'] },
	student: { id: FAMILY, roles: ['student'], grades: ['3'] },
	teacher: { id: FAMILY, roles: ['prospect', 'staff'], grades: [] },
	teacherParent: { id: FAMILY, roles: ['guardian', 'staff'], grades: ['3'] },
	admin: { id: FAMILY, roles: ['prospect', 'admin'], grades: [] },
	finance: { id: FAMILY, roles: ['prospect', 'finance'], grades: [] },
	developer: { id: FAMILY, roles: ['prospect', 'developer'], grades: [] },
};
const docs = {
	pagePublic: { kind: 'page', audience: 'public' },
	pageFamilies: { kind: 'page', audience: 'families' },
	pageStaff: { kind: 'page', audience: 'staff' },
	filePublic: { kind: 'file', audience: 'public' },
	fileEveryone: { kind: 'file', audience: 'everyone' },
	fileStaff: { kind: 'file', audience: 'staff' },
	fileGrade3: { kind: 'file', audience: 'grade', grade: '3' },
	fileGrade5: { kind: 'file', audience: 'grade', grade: '5' },
	fileMine: { kind: 'file', audience: 'family', familyId: FAMILY },
	fileTheirs: { kind: 'file', audience: 'family', familyId: OTHER },
};
// Expected access. Rows: viewers (signedOut = null); columns in the order of `docs`.
const T = true, F = false;
const matrix = {
	//             pPub pFam pStaff fPub fEvery fStaff grade3 grade5 mine theirs
	signedOut:     [T,  F,   F,     T,   F,     F,     F,     F,     F,   F],
	prospect:      [T,  F,   F,     T,   F,     F,     F,     F,     F,   F],
	applicant:     [T,  F,   F,     T,   F,     F,     F,     F,     F,   F],
	guardian:      [T,  T,   F,     T,   T,     F,     T,     F,     T,   F],
	student:       [T,  T,   F,     T,   F,     F,     F,     F,     F,   F],
	teacher:       [T,  T,   T,     T,   T,     T,     T,     T,     F,   F],
	teacherParent: [T,  T,   T,     T,   T,     T,     T,     T,     T,   F],
	admin:         [T,  T,   T,     T,   T,     T,     T,     T,     T,   T],
	finance:       [T,  F,   F,     T,   F,     F,     F,     F,     F,   F],
	developer:     [T,  F,   F,     T,   F,     F,     F,     F,     F,   F],
};

test('canSee: every role (and signed out) × every stored visibility', () => {
	assert.deepEqual(Object.keys(matrix), Object.keys(viewers));
	for (const [who, row] of Object.entries(matrix)) {
		assert.equal(row.length, Object.keys(docs).length, who);
		Object.values(docs).forEach((doc, index) => {
			assert.equal(canSee(doc, viewers[who]), row[index], `${who} › ${Object.keys(docs)[index]}`);
		});
	}
});

test('canSee: the ladder and the lines it must not cross', () => {
	// Public is the only thing a signed-out visitor, a prospect or an applicant reads.
	for (const who of ['signedOut', 'prospect', 'applicant']) {
		const seen = Object.entries(docs).filter(([, doc]) => canSee(doc, viewers[who])).map(([name]) => name);
		assert.deepEqual(seen, ['pagePublic', 'filePublic'], who);
	}
	// Nested: anything a rung shows, Public shows too.
	for (const viewer of Object.values(viewers)) {
		if (canSee(docs.pageFamilies, viewer)) assert.equal(canSee(docs.pagePublic, viewer), true);
		if (canSee(docs.fileStaff, viewer)) assert.equal(canSee(docs.fileEveryone, viewer), true);
	}
	// Staff only: teachers and admins, never a family.
	assert.equal(canSee(docs.fileStaff, viewers.guardian), false);
	assert.equal(canSee(docs.pageStaff, viewers.guardian), false);
	// One grade: those families plus staff. One family: that family plus admins, not teachers.
	assert.equal(canSee(docs.fileGrade5, viewers.teacher), true);
	assert.equal(canSee(docs.fileMine, viewers.teacher), false);
	assert.equal(canSee(docs.fileTheirs, viewers.teacherParent), false);
	// Access is the union of roles: a teacher who is a parent sees both sides.
	assert.equal(canSee(docs.fileMine, viewers.teacherParent) && canSee(docs.pageStaff, viewers.teacherParent), true);
	// A grade file needs a grade; unknown stored values are nobody's but admins'.
	assert.equal(canSee({ kind: 'file', audience: 'grade', grade: '' }, { ...viewers.guardian, grades: [''] }), false);
	assert.equal(canSee({ kind: 'file', audience: 'mystery' }, viewers.teacher), false);
	assert.equal(canSee({ kind: 'page', audience: 'everyone' }, viewers.guardian), false, '"everyone" is a file value only');
	assert.equal(canSee({ kind: 'file', audience: 'mystery' }, viewers.admin), true);
	assert.equal(canSee({ kind: 'file', audience: 'mystery' }, null), false);
	// A family file with no family attached is no one's.
	assert.equal(canSee({ kind: 'file', audience: 'family', familyId: '' }, { ...viewers.guardian, id: '' }), false);
});

test('stored values: each kind keeps its own, unknowns fall back to Families and staff', () => {
	assert.equal(pageAudience('public'), 'public');
	assert.equal(pageAudience('everyone'), 'families');
	assert.equal(pageAudience(undefined), 'families');
	assert.equal(fileAudience('staff'), 'staff');
	assert.equal(fileAudience('families'), 'everyone');
	assert.equal(fileAudience(null), 'everyone');
});

test('reading list: admins can open other families’ files but don’t list them as their own', () => {
	assert.equal(inReadingList(docs.fileTheirs, viewers.admin), false);
	assert.equal(inReadingList(docs.fileMine, { ...viewers.admin, roles: ['guardian', 'admin'] }), true);
	assert.equal(inReadingList(docs.fileGrade5, viewers.admin), true);
	assert.equal(inReadingList(docs.pageStaff, viewers.guardian), false);
	assert.equal(inReadingList(docs.fileEveryone, viewers.teacher), true);
});

test('one set of labels for who can see it, identical for both kinds', () => {
	assert.equal(visibilityLabel(docs.pagePublic), 'Public');
	assert.equal(visibilityLabel(docs.filePublic), 'Public');
	assert.equal(visibilityLabel(docs.pageFamilies), 'Families and staff');
	assert.equal(visibilityLabel(docs.fileEveryone), 'Families and staff');
	assert.equal(visibilityLabel(docs.pageStaff), 'Staff only');
	assert.equal(visibilityLabel(docs.fileStaff), 'Staff only');
	assert.equal(visibilityLabel(docs.fileGrade3), '3rd grade families');
	assert.equal(visibilityLabel({ kind: 'file', audience: 'grade', grade: 'K' }), 'Kindergarten families');
	assert.equal(visibilityLabel(docs.fileMine), 'One family');
	// The ladder, in order, storing the existing values; uploads add One grade and One family.
	assert.deepEqual(VISIBILITY_OPTIONS.page.map((item) => item.value), ['public', 'families', 'staff']);
	assert.deepEqual(VISIBILITY_OPTIONS.file.map((item) => item.value), ['public', 'everyone', 'staff', 'grade', 'family']);
	assert.deepEqual(VISIBILITY_OPTIONS.page.map((item) => item.label), ['Public', 'Families and staff', 'Staff only']);
	assert.deepEqual(VISIBILITY_OPTIONS.file.map((item) => item.label), ['Public', 'Families and staff', 'Staff only', 'One grade', 'One family']);
	// Same words for both kinds on the shared rungs.
	for (let index = 0; index < 3; index += 1) assert.deepEqual([VISIBILITY_OPTIONS.page[index].label, VISIBILITY_OPTIONS.page[index].hint], [VISIBILITY_OPTIONS.file[index].label, VISIBILITY_OPTIONS.file[index].hint]);
	const hint = (label) => VISIBILITY_OPTIONS.file.find((item) => item.label === label).hint;
	assert.equal(hint('Public'), 'Anyone with the link. No sign-in. Can be linked from trinityclassical.academy.');
	assert.equal(hint('Families and staff'), 'Every family and all staff, after signing in. Not on the public website.');
	assert.equal(hint('Staff only'), 'Teachers and admins, after signing in. Families cannot see it.');
	assert.equal(hint('One grade'), 'Families with a student in this grade, plus staff.');
	assert.equal(hint('One family'), 'Only this family, plus admins. No other families or teachers.');
	assert.equal(ADMINS_SEE_EVERYTHING, 'Admins always see everything.');
	for (const option of [...VISIBILITY_OPTIONS.page, ...VISIBILITY_OPTIONS.file]) assert.notEqual(option.label, 'Everyone');
	// Reading lists tag staff-only rows.
	assert.equal(isStaffOnly(docs.pageStaff), true);
	assert.equal(isStaffOnly(docs.fileStaff), true);
	assert.equal(isStaffOnly(docs.fileEveryone), false);
});

test('publishing states both facts: who can read it, and who is emailed', () => {
	assert.equal(publishSentence(docs.pagePublic, null), 'Anyone with the link can read it. No one is emailed.');
	assert.equal(publishSentence(docs.fileStaff, null), 'Teachers and admins can read it after signing in. No one is emailed.');
	assert.equal(publishSentence(docs.fileEveryone, { families: 4, staff: 2 }), 'Every family and all staff can read it after signing in. 4 families and 2 staff will be emailed.');
	assert.equal(publishSentence(docs.fileMine, { families: 1, staff: 0 }), 'Only this family and admins can read it. 1 family will be emailed.');
	assert.equal(publishSentence(docs.pageStaff, { families: 0, staff: 3 }), 'Teachers and admins can read it after signing in. 3 staff will be emailed.');
	assert.equal(publishSentence(docs.fileGrade3, { families: 0, staff: 0 }), '3rd grade families and staff can read it after signing in. No one is emailed.');
	assert.equal(readersSentence(docs.pageFamilies), 'Every family and all staff can read it after signing in.');
	assert.equal(emailChoiceLabel(docs.pageStaff), 'Email staff that it’s available');
	assert.equal(emailChoiceLabel(docs.pagePublic), 'Email families that it’s available');
	assert.equal(emailChoiceLabel(docs.fileGrade3), 'Email families that it’s available');
	assert.equal(recipientsPhrase({ families: 0, staff: 0 }), 'no one');
});

test('recipients follow visibility; Public never emails the public; one email per account', () => {
	const A = 'aaaaaaaa-0000-4000-8000-000000000001', B = 'aaaaaaaa-0000-4000-8000-000000000002', TP = 'aaaaaaaa-0000-4000-8000-000000000003', T1 = 'aaaaaaaa-0000-4000-8000-000000000004';
	const pool = {
		households: [{ id: A, email: 'a@example.com', grades: ['3'] }, { id: B, email: 'b@example.com', grades: ['6'] }, { id: TP, email: 'tp@example.com', grades: ['4'] }],
		// The teacher-parent's staff sign-in belongs to household TP: one email, as a family.
		staff: [{ email: 'tp@example.com', familyId: TP }, { email: 't1@example.com', familyId: T1 }],
	};
	const count = (doc) => recipientCount(doc, pool);
	assert.deepEqual(count(docs.pagePublic), { families: 3, staff: 1 });
	assert.deepEqual(count(docs.filePublic), { families: 3, staff: 1 });
	assert.deepEqual(count(docs.pageFamilies), count(docs.fileEveryone));
	assert.deepEqual(count(docs.pageStaff), { families: 0, staff: 2 });
	assert.deepEqual(count(docs.fileStaff), { families: 0, staff: 2 });
	assert.deepEqual(count({ kind: 'file', audience: 'grade', grade: '3' }), { families: 1, staff: 2 });
	assert.deepEqual(count({ kind: 'file', audience: 'grade', grade: '4' }), { families: 1, staff: 1 }, 'the teacher-parent gets the family copy only');
	assert.deepEqual(count({ kind: 'file', audience: 'family', familyId: B }), { families: 1, staff: 0 });
	assert.deepEqual(count({ kind: 'file', audience: 'family', familyId: OTHER }), { families: 0, staff: 0 });
	assert.deepEqual(count({ kind: 'file', audience: 'mystery' }), { families: 0, staff: 0 });
	// Every emailed household and person could open it (canSee), and the emails are distinct.
	const picked = pickRecipients(docs.pagePublic, pool);
	const emails = [...picked.households.map((home) => home.email), ...picked.staff.map((person) => person.email)];
	assert.equal(new Set(emails).size, emails.length);
	for (const home of pickRecipients(docs.fileGrade3, pool).households) assert.equal(canSee(docs.fileGrade3, { id: home.id, roles: ['guardian'], grades: home.grades }), true);
});

test('categories: stored values keep, labels change, unknowns land in General info', () => {
	assert.deepEqual(DOC_CATEGORIES.map((item) => item.label), ['Handbooks & policies', 'Calendars', 'Supply lists', 'Report cards', 'Letters', 'General info']);
	assert.equal(categoryLabel('Handbooks and policies'), 'Handbooks & policies');
	assert.equal(categoryLabel('Forms and info'), 'General info');
	assert.equal(categoryLabel('Report cards'), 'Report cards');
	assert.equal(categoryLabel('handbook'), 'Handbooks & policies');
	assert.equal(categoryLabel('Newsletters'), 'Letters');
	assert.equal(categoryLabel('Something else'), 'General info');
	assert.equal(categoryLabel(''), 'General info');
	// Writing back keeps the stored vocabulary.
	assert.equal(categoryValue('General info'), 'Forms and info');
	assert.equal(categoryValue('Handbooks & policies'), 'Handbooks and policies');
	assert.equal(categoryValue('Calendars'), 'Calendars');
	assert.equal(formatTag({ kind: 'page' }), 'Page');
	assert.equal(formatTag({ kind: 'file', contentType: 'application/pdf' }), 'PDF');
	assert.equal(formatTag({ kind: 'file', contentType: 'image/png', fileName: 'map.png' }), 'File');
});

test('both kinds of document check access with the one shared rule', () => {
	const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
	assert.match(read('packages/school/src/docs-forms.ts'), /import \{ canSee, fileAudience, inReadingList, type AccessDoc, type FileAudience, type RecipientCount \} from '\.\/document-access\.ts'/);
	assert.doesNotMatch(read('packages/school/src/docs-forms.ts'), /function seesDoc/);
	assert.match(read('portal/src/pages/documents/[slug].astro'), /canSee\(/);
	assert.match(read('portal/src/lib/pages/reading-list.ts'), /inReadingList\(/);
});

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

process.env.ADMISSIONS_STORE = 'file';
process.env.FAMILY_SESSION_SECRET ||= 'ci-family-secret';

const { db, dbReady, hashPassword, issueFamilySession, saveSchoolDocument, saveSchoolForm, addTourSlot, schoolYearOf, createDoc, saveDocDraft, publishDocVersion, startDocDraft, addDocComment, setDocVersionLabel } = await import('@tca/school');
await dbReady();

const stamp = Date.now();
const password = 'correct-horse-battery';
const hash = await hashPassword(password);
const ada = { id: randomUUID(), email: `ada-${stamp}@example.com`, name: 'Ada Brook' };
const bea = { id: randomUUID(), email: `bea-${stamp}@example.com`, name: 'Bea Cole' };
const pat = { id: randomUUID(), email: `pat-${stamp}@example.com`, name: 'Pat Lee' };
const office = { id: randomUUID(), email: `office-${stamp}@trinityclassical.academy`, name: 'Office' };
const developer = { id: randomUUID(), email: `dev-${stamp}@trinityclassical.academy`, name: 'Dev Person' };
// Sidebar areas: a head of school who teaches (Admin + Teacher), a teacher whose child is enrolled
// (Teacher + Family: two inboxes), and a 7th grader with their own sign-in.
const headTeacher = { id: randomUUID(), email: `head-${stamp}@trinityclassical.academy`, name: 'Hal Reyes' };
const teacherParent = { id: randomUUID(), email: `tp-${stamp}@example.com`, name: 'Tess Park' };
const kid = { id: randomUUID(), email: `kid-${stamp}@example.com`, name: 'Kim Vale', studentEmail: `kim-${stamp}@example.com` };
// Documents: a teacher with no children (reads Families and staff and Staff only documents, never a family's files).
const teacher = { id: randomUUID(), email: `teacher-${stamp}@trinityclassical.academy`, name: 'Tom Hart' };

async function family(row, roles, passwordHash = '') {
	await db()`insert into families (id, name, email, phone, password_hash, roles) values (${row.id}, ${row.name}, ${row.email}, ${''}, ${passwordHash}, ${roles})`;
	// Staff, admin and developer access belong to the person's sign-in email; guardian comes from an enrolled child.
	const personRoles = roles.filter((role) => ['staff', 'admin', 'super_admin', 'developer'].includes(role));
	await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, password_hash, roles) values (${randomUUID()}, ${row.id}, ${row.email}, ${true}, ${new Date().toISOString()}, ${passwordHash || null}, ${personRoles})`;
}

await family(ada, ['guardian']);
await family(bea, ['guardian']);
await family(pat, ['prospect'], hash);
// The office runs People and Hiring too: existing admins become super admins on release (super_admin_v1).
await family(office, ['admin', 'super_admin']);
await family(developer, ['developer']);
await family(headTeacher, ['staff', 'admin']);
await family(teacherParent, ['guardian', 'staff']);
await family(kid, ['guardian']);
await family(teacher, ['staff']);
const adaStudent = randomUUID();
const beaStudent = randomUUID();
const tessStudent = randomUUID();
const kimStudent = randomUUID();
await db()`insert into children (id, family_id, kind, name, grade) values (${adaStudent}, ${ada.id}, 'student', ${'Noah Brook'}, ${'3'})`;
await db()`insert into children (id, family_id, kind, name, grade) values (${beaStudent}, ${bea.id}, 'student', ${'Mia Cole'}, ${'6'})`;
await db()`insert into children (id, family_id, kind, name, grade) values (${tessStudent}, ${teacherParent.id}, 'student', ${'Theo Park'}, ${'4'})`;
await db()`insert into children (id, family_id, kind, name, grade) values (${kimStudent}, ${kid.id}, 'student', ${'Kim Vale'}, ${'7'})`;
// Enrolled this year: that is what makes these households guardians.
for (const [child, grade] of [[adaStudent, '3'], [beaStudent, '6'], [tessStudent, '4'], [kimStudent, '7']]) await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${child}, ${schoolYearOf()}, ${grade}, 'enrolled')`;
// Kim's own sign-in: a family email tied to the child.
await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, roles, child_id) values (${randomUUID()}, ${kid.id}, ${kid.studentEmail}, ${false}, ${new Date().toISOString()}, ${[]}, ${kimStudent})`;

const pdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
const privateDoc = await saveSchoolDocument({
	title: 'Ada report card',
	category: 'Report cards',
	audience: 'family',
	grade: '',
	familyId: ada.id,
	publish: true,
	email: false,
	file: { bytes: pdf, name: 'ada.pdf', contentType: 'application/pdf' },
});
const publicDoc = await saveSchoolDocument({
	title: 'Family handbook',
	category: 'Handbooks and policies',
	audience: 'everyone',
	grade: '',
	familyId: '',
	publish: true,
	email: false,
	file: { bytes: pdf, name: 'handbook.pdf', contentType: 'application/pdf' },
});
if (!privateDoc.ok || !publicDoc.ok) throw new Error('seed documents failed');
const form = await saveSchoolForm({
	title: 'Photo release',
	instructions: 'One answer is enough.',
	audience: 'everyone',
	grade: '',
	dueOn: '2027-01-31',
	questions: [{ id: randomUUID(), label: 'Permission', type: 'yesno', required: true }],
	publish: true,
});
if (!form.ok) throw new Error(form.error);
// A handbook draft in review (Documents › Handbooks & policies), shared by Teacher and Admin.
const handbook = await createDoc({ title: `Staff handbook ${stamp}`, description: '', audience: 'staff', by: office.email });
if (!handbook.ok) throw new Error(handbook.error);
// Documents in every shape the one list and the reading page show: a published written handbook for
// families and staff (the old bookmark /staff/documents/<slug>), a published staff-only policy, a
// calendar for everyone, a 3rd grade supply list (Ada's grade) and an unpublished letter.
async function published(title, audience, note = '') {
	const doc = await createDoc({ title, description: '', audience, by: office.email });
	if (!doc.ok) throw new Error(doc.error);
	const saved = await saveDocDraft({ versionId: doc.versionId, body: `# Welcome\n\n${title}: the first section.`, by: office.email });
	if (!saved.ok) throw new Error(saved.error);
	// A staff comment left while it was a draft: it must never reach readers or the published view.
	if (note && !(await addDocComment({ versionId: doc.versionId, body: note, quote: 'the first section', author: { name: 'Office', email: office.email } })).ok) throw new Error('comment');
	const live = await publishDocVersion(doc.versionId, office.email);
	if (!live.ok) throw new Error(live.error);
	return doc;
}
const handbookNote = `Staff-only review note ${stamp}`;
const studentHandbook = await published(`Student handbook ${stamp}`, 'families', handbookNote);
// Published with a new draft open: the published version points to the draft, the draft takes comments.
const visitorPolicy = await published(`Visitor policy ${stamp}`, 'families');
const visitorDraft = await startDocDraft(visitorPolicy.id, office.email);
if (!visitorDraft.ok) throw new Error(visitorDraft.error);
const staffPolicy = await published(`Staff conduct policy ${stamp}`, 'staff');
const fileDoc = (title, category, audience, grade, publish) => saveSchoolDocument({ title, category, audience, grade, familyId: '', publish, email: false, file: { bytes: pdf, name: `${title}.pdf`, contentType: 'application/pdf' } });
const calendarDoc = await fileDoc(`Spring calendar ${stamp}`, 'Calendars', 'everyone', '', true);
const supplyDoc = await fileDoc(`3rd grade supplies ${stamp}`, 'Supply lists', 'grade', '3', true);
const draftDoc = await fileDoc(`Draft letter ${stamp}`, 'Forms and info', 'everyone', '', false);
for (const item of [calendarDoc, supplyDoc, draftDoc]) if (!item.ok) throw new Error(item.error);
// The visibility ladder (documents-visibility): a Public handbook (with a staff note from its draft
// that must never reach readers), a Public file, and a Staff only file. Nothing here emails.
const publicNote = `Public draft note ${stamp}`;
const publicHandbook = await published(`Public handbook ${stamp}`, 'public', publicNote);
const publicFile = await fileDoc(`Public calendar ${stamp}`, 'Calendars', 'public', '', true);
const publicDraftFile = await fileDoc(`Public draft file ${stamp}`, 'Letters', 'public', '', false);
const staffFile = await fileDoc(`Staff schedule ${stamp}`, 'Letters', 'staff', '', true);
for (const item of [publicFile, publicDraftFile, staffFile]) if (!item.ok) throw new Error(item.error);
// Written drafts to publish from the review page: a Public one (closed to readers until then) and a
// Staff only one (published with "Email staff" ticked).
async function draftWith(title, audience) {
	const doc = await createDoc({ title, description: '', audience, by: office.email });
	if (!doc.ok) throw new Error(doc.error);
	const saved = await saveDocDraft({ versionId: doc.versionId, body: `# Welcome\n\n${title}: the first section.`, by: office.email });
	if (!saved.ok) throw new Error(saved.error);
	return doc;
}
// Previous years (documents-previous-years): the Public Student Handbook (/handbook points here) published
// for three school years with an open draft for the next one (a staff note on it), and a Families and staff
// policy published for two. Each year's text says which year it is.
async function years(title, audience, labels, note) {
	const doc = await createDoc({ title, description: '', audience, by: office.email });
	if (!doc.ok) throw new Error(doc.error);
	let versionId = doc.versionId;
	const write = async (label, body) => {
		await setDocVersionLabel(versionId, label);
		const saved = await saveDocDraft({ versionId, body: `# Welcome\n\n${body}`, by: office.email });
		if (!saved.ok) throw new Error(saved.error);
	};
	for (const [index, label] of labels.entries()) {
		if (index) {
			const next = await startDocDraft(doc.id, office.email);
			if (!next.ok) throw new Error(next.error);
			versionId = next.id;
		}
		await write(label, `${title}: the ${label} text.`);
		const live = await publishDocVersion(versionId, office.email);
		if (!live.ok) throw new Error(live.error);
	}
	if (note) {
		const next = await startDocDraft(doc.id, office.email);
		if (!next.ok) throw new Error(next.error);
		versionId = next.id;
		await write('2027–28 School Year', `${title}: the next year's draft text.`);
		if (!(await addDocComment({ versionId, body: note, quote: 'draft text', author: { name: 'Office', email: office.email } })).ok) throw new Error('comment');
	}
	return doc;
}
const yearsNote = `Next year draft note ${stamp}`;
const yearsHandbook = await years('Student Handbook', 'public', ['2024–25 School Year', '2025–26 School Year', '2026–27 School Year'], yearsNote);
if (yearsHandbook.slug !== 'student-handbook') throw new Error(`expected the slug student-handbook (got ${yearsHandbook.slug}); seed a fresh database`);
const yearsPolicy = await years(`Visitor years policy ${stamp}`, 'families', ['2025–26 School Year', '2026–27 School Year'], '');
const publicDraftDoc = await draftWith(`Public draft handbook ${stamp}`, 'public');
const staffMailDraft = await draftWith(`Staff memo ${stamp}`, 'staff');

// Local fixtures: tour reads no longer create dates at runtime.
const tourSlot = await addTourSlot({ date: '2028-05-21', start: '10:00', end: '11:00', capacity: 12, capacityUnit: 'people', published: true });
if (!tourSlot.ok && tourSlot.error !== 'That slot already exists.') throw new Error(tourSlot.error);
const tourRequest = randomUUID();
await db()`insert into tour_holds (id, family_id, kind, family_name, email, other_time, head_count)
  values (${tourRequest}, ${pat.id}, 'other', ${pat.name}, ${pat.email}, 'Wed · Morning', 3)`;

// Developer → Emails → Audit log: a few attempts of each kind, including rows logged before
// keys and bodies were kept (empty template, no body, no Resend id), like production's oldest rows.
const mailMark = `auditlog${stamp}`;
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const mail = [
	{ at: ago(5), template: 'tour.booked', recipient: `ada-${mailMark}@example.com`, subject: `Your Trinity tour time ${mailMark}`, delivered: true, reason: '', resend_id: `re_${mailMark}`, body_text: 'Hello Ada,\n\nYou are booked.', body_html: '<!doctype html><html><body style="background:#f4f2ea"><p style="font:16px Georgia">Hello Ada, you are booked.</p><script>parent.document.title="pwned"</script></body></html>' },
	{ at: ago(20), template: 'staff.inquiry', recipient: `office-${mailMark}@example.com`, subject: `New inquiry ${mailMark}`, delivered: true, reason: '', resend_id: `re_${mailMark}_2`, body_text: 'Name: Ada\nEmail: ada@example.com', body_html: null },
	{ at: ago(60), template: 'tour.booked', recipient: `cy-${mailMark}@example.com`, subject: `Rejected tour ${mailMark}`, delivered: false, reason: 'resend-rejected', resend_id: null, body_text: 'Body', body_html: null },
	{ at: ago(90), template: 'classroom.missing', recipient: `ada-${mailMark}@example.com`, subject: `Missing work ${mailMark}`, delivered: false, reason: 'turned-off', resend_id: null, body_text: 'Missing', body_html: null },
	{ at: ago(60 * 24 * 3), template: '', recipient: `ada-${mailMark}@example.com`, subject: `Legacy alert ${mailMark}`, delivered: true, reason: '', resend_id: null, body_text: null, body_html: null },
];
for (const row of mail) {
	await db()`insert into email_log (at, template, recipient, subject, delivered, reason, resend_id, body_text, body_html)
		values (${row.at}, ${row.template}, ${row.recipient}, ${row.subject}, ${row.delivered}, ${row.reason}, ${row.resend_id}, ${row.body_text}, ${row.body_html})`;
}

const seed = {
	password,
	mailMark,
	developer,
	headTeacher,
	teacherParent,
	handbook: handbook.slug,
	teacher,
	studentHandbook: studentHandbook.slug,
	studentHandbookVersion: studentHandbook.versionId,
	handbookNote,
	visitorPolicy: visitorPolicy.slug,
	visitorPolicyVersion: visitorPolicy.versionId,
	visitorDraft: visitorDraft.id,
	staffPolicy: staffPolicy.slug,
	calendarDoc: calendarDoc.id,
	supplyDoc: supplyDoc.id,
	draftDoc: draftDoc.id,
	kid,
	tourRequest,
	pat,
	ada,
	bea,
	office,
	privateDoc: privateDoc.id,
	publicDoc: publicDoc.id,
	publicHandbook: publicHandbook.slug,
	publicHandbookVersion: publicHandbook.versionId,
	publicNote,
	publicFile: publicFile.id,
	publicDraftFile: publicDraftFile.id,
	publicDraftDoc: publicDraftDoc.slug,
	yearsHandbook: yearsHandbook.slug,
	yearsNote,
	yearsPolicy: yearsPolicy.slug,
	staffMailDraft: staffMailDraft.slug,
	staffFile: staffFile.id,
	cookies: {
		ada: issueFamilySession(ada.id, ada.email),
		bea: issueFamilySession(bea.id, bea.email),
		pat: issueFamilySession(pat.id, pat.email),
		office: issueFamilySession(office.id, office.email),
		developer: issueFamilySession(developer.id, developer.email),
		headTeacher: issueFamilySession(headTeacher.id, headTeacher.email),
		teacherParent: issueFamilySession(teacherParent.id, teacherParent.email),
		student: issueFamilySession(kid.id, kid.studentEmail),
		teacher: issueFamilySession(teacher.id, teacher.email),
	},
};
// A school always has this year's terms; making them here keeps one-time setup out of the page query budgets.
await (await import('@tca/school')).listTerms();
// PERF_SEED: where to write it (every e2e script reads the same variable), so parallel local runs don't collide.
writeFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', JSON.stringify(seed));
console.log('seeded', ada.email, bea.email);

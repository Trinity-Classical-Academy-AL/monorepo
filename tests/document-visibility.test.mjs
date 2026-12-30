import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Phase 2 of Documents: the "Who can see it" ladder (Public, Families and staff, Staff only, One grade,
// One family), its additive schema change, signed-out reading of Public documents, and email only
// when an admin opts in at publish.
delete process.env.RESEND_API_KEY; // never reach Resend from tests
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const school = () => import('@tca/school');

dbtest('migration: widens the old two-value check in place, keeps every row, and is a no-op the second time', async (t) => {
	const { db, dbReady } = await school();
	const { SCHOOL_DOCS_SCHEMA_SQL } = await import('../packages/school/src/school-docs-schema.ts');
	await dbReady();
	const sql = db();
	const keep = randomUUID(), staffDoc = randomUUID();
	t.after(async () => { await sql`delete from documents where id in (${keep}, ${staffDoc}) or slug like 'phase2-mig-%'`; });
	await sql`delete from documents where audience = 'public'`;
	// A database from before Phase 2: the original inline check, under Postgres's default name.
	await sql`alter table documents drop constraint if exists documents_audience_check`;
	await sql`alter table documents add constraint documents_audience_check check (audience in ('families', 'staff'))`;
	await sql`insert into documents (id, slug, title, audience) values (${keep}, ${`phase2-mig-${keep}`}, 'Kept', 'families'), (${staffDoc}, ${`phase2-mig-${staffDoc}`}, 'Kept staff', 'staff')`;
	const def = async () => (await sql`select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'documents_audience_check' and conrelid = 'documents'::regclass`).map((row) => row.d);
	await assert.rejects(sql`insert into documents (id, slug, title, audience) values (${randomUUID()}, 'phase2-mig-old', 'x', 'public')`, /documents_audience_check/);

	await sql.unsafe(SCHOOL_DOCS_SCHEMA_SQL).simple();
	const widened = await def();
	assert.equal(widened.length, 1, 'one check, same name');
	assert.match(widened[0], /'public'/);
	assert.match(widened[0], /'families'/);
	assert.match(widened[0], /'staff'/);
	// Idempotent: running it again changes nothing.
	await sql.unsafe(SCHOOL_DOCS_SCHEMA_SQL).simple();
	assert.deepEqual(await def(), widened);
	// Stored values are untouched; the new one is accepted; anything else still isn't.
	assert.deepEqual((await sql`select id, audience from documents where id in (${keep}, ${staffDoc}) order by title`).map((row) => row.audience), ['families', 'staff']);
	await sql`insert into documents (id, slug, title, audience) values (${randomUUID()}, 'phase2-mig-public', 'Public', 'public')`;
	await assert.rejects(sql`insert into documents (id, slug, title, audience) values (${randomUUID()}, 'phase2-mig-bad', 'x', 'everyone')`, /documents_audience_check/);
});

dbtest('uploads accept Public and Staff only; other choices drop a stray grade or family', async (t) => {
	const { db, saveSchoolDocument, listAdminDocuments } = await school();
	const pdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
	const ids = [];
	t.after(async () => { if (ids.length) await db()`delete from school_documents where id in ${db()(ids)}`; });
	for (const audience of ['public', 'staff']) {
		const saved = await saveSchoolDocument({ title: `Phase 2 ${audience}`, category: 'Letters', audience, grade: '3', familyId: '', publish: true, email: false, file: { bytes: pdf, name: 'a.pdf', contentType: 'application/pdf' } });
		assert.ok(saved.ok, saved.error);
		assert.equal(saved.emailed, null, 'unticked: no one is emailed');
		ids.push(saved.id);
	}
	const rows = (await listAdminDocuments()).filter((row) => ids.includes(row.id));
	assert.deepEqual(rows.map((row) => [row.audience, row.grade]).sort(), [['public', ''], ['staff', '']]);
	// An unknown value is stored as Families and staff, never as Public.
	const odd = await saveSchoolDocument({ title: 'Phase 2 odd', category: 'Letters', audience: 'world', grade: '', familyId: '', publish: false, email: false, file: { bytes: pdf, name: 'a.pdf', contentType: 'application/pdf' } });
	assert.ok(odd.ok); ids.push(odd.id);
	assert.equal((await db()`select audience from school_documents where id = ${odd.id}`)[0].audience, 'everyone');
});

dbtest('signed-out readers: only published Public documents and files, never drafts', async (t) => {
	const { db, createDoc, saveDocDraft, publishDocVersion, startDocDraft, publicDocExists, publicFileExists, publishedDoc, readDocumentBytes, saveSchoolDocument, setDocAudience } = await school();
	const sql = db();
	const slugs = [], files = [];
	t.after(async () => {
		if (slugs.length) await sql`delete from documents where slug in ${sql(slugs)}`;
		if (files.length) await sql`delete from school_documents where id in ${sql(files)}`;
	});
	const make = async (title, audience, publish = true) => {
		const doc = await createDoc({ title, audience, by: 'a' });
		assert.ok(doc.ok); slugs.push(doc.slug);
		await saveDocDraft({ versionId: doc.versionId, body: `# One\n\n${title} body`, by: 'a' });
		if (publish) assert.ok((await publishDocVersion(doc.versionId, 'a')).ok);
		return doc;
	};
	const pub = await make(`Phase2 public ${Date.now()}`, 'public');
	const fam = await make(`Phase2 families ${Date.now()}`, 'families');
	const draftOnly = await make(`Phase2 draft ${Date.now()}`, 'public', false);
	assert.equal(await publicDocExists(pub.slug), true);
	assert.equal(await publicDocExists(fam.slug), false);
	assert.equal(await publicDocExists(draftOnly.slug), false, 'a Public document with no published version stays closed');
	assert.equal(await publicDocExists('no-such-document'), false);
	// A new draft of a public document: readers still get the published version only.
	const next = await startDocDraft(pub.id, 'a');
	assert.ok(next.ok);
	await saveDocDraft({ versionId: next.id, body: '# Draft only\n\nNot yet', by: 'a' });
	const found = await publishedDoc(pub.slug);
	assert.match(found.version.body, /^# One\n/);
	// Visibility is a standing property: changing it closes the door right away.
	assert.ok((await setDocAudience(pub.id, 'families')).ok);
	assert.equal(await publicDocExists(pub.slug), false);

	const pdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
	const file = (audience, publish) => saveSchoolDocument({ title: `Phase2 file ${audience}`, category: 'Letters', audience, grade: '', familyId: '', publish, email: false, file: { bytes: pdf, name: 'a.pdf', contentType: 'application/pdf' } });
	const open = await file('public', true), closed = await file('everyone', true), draft = await file('public', false);
	files.push(open.id, closed.id, draft.id);
	assert.equal(await publicFileExists(open.id), true);
	assert.equal(await publicFileExists(closed.id), false);
	assert.equal(await publicFileExists(draft.id), false);
	assert.equal(await publicFileExists('not-a-uuid'), false);
	assert.ok(await readDocumentBytes(null, open.id), 'signed out downloads a Public file');
	assert.equal(await readDocumentBytes(null, closed.id), null);
	assert.equal(await readDocumentBytes(null, draft.id), null);
});

dbtest('email only when ticked at publish, to exactly the counted people', async (t) => {
	const { db, saveSchoolDocument, documentRecipientCounts, recipientPool, notifyDocument, schoolYearOf } = await school();
	const sql = db();
	const stamp = Date.now();
	const fam = randomUUID(), kid = randomUUID(), teacher = randomUUID();
	const famEmail = `p2-fam-${stamp}@example.com`, teacherEmail = `p2-teacher-${stamp}@example.com`;
	const files = [];
	t.after(async () => {
		if (files.length) await sql`delete from school_documents where id in ${sql(files)}`;
		await sql`delete from families where id in (${fam}, ${teacher})`;
	});
	await sql`insert into families (id, name, email, phone, roles) values (${fam}, 'P2 Family', ${famEmail}, '', ${['guardian']}), (${teacher}, 'P2 Teacher', ${teacherEmail}, '', ${['staff']})`;
	await sql`insert into family_emails (id, family_id, email, is_primary, roles) values (${randomUUID()}, ${fam}, ${famEmail}, true, ${[]}), (${randomUUID()}, ${teacher}, ${teacherEmail}, true, ${['staff']})`;
	await sql`insert into children (id, family_id, kind, name, grade) values (${kid}, ${fam}, 'student', 'P2 Kid', '2')`;
	await sql`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${kid}, ${schoolYearOf()}, '2', 'enrolled')`;
	const sent = async (title) => (await sql`select recipient from email_log where template = 'document.new' and subject = ${`New document: ${title}`}`).map((row) => row.recipient);
	const pdf = new TextEncoder().encode('%PDF-1.4\n%%EOF');
	const upload = async (title, audience, extra) => {
		const saved = await saveSchoolDocument({ title, category: 'Letters', audience, grade: '', familyId: '', file: { bytes: pdf, name: 'a.pdf', contentType: 'application/pdf' }, ...extra });
		assert.ok(saved.ok, saved.error); files.push(saved.id); return saved;
	};
	// Unticked, a draft, or a plain save: nothing, whatever the visibility.
	const quiet = `P2 quiet ${stamp}`;
	await upload(quiet, 'public', { publish: true, email: false });
	await upload(quiet, 'everyone', { publish: false, email: true });
	assert.deepEqual(await sent(quiet), []);

	// Ticked: the count shown beforehand is exactly who gets it.
	const counts = await documentRecipientCounts('file', ['2']);
	const pool = await recipientPool();
	assert.ok(pool.households.some((home) => home.id === fam), 'an enrolled household is a family recipient');
	assert.ok(pool.staff.some((person) => person.email === teacherEmail), 'staff are staff recipients');
	const loud = `P2 public ${stamp}`;
	const saved = await upload(loud, 'public', { publish: true, email: true });
	assert.deepEqual(saved.emailed, counts.audience.public);
	const got = await sent(loud);
	assert.equal(got.length, counts.audience.public.families + counts.audience.public.staff);
	assert.ok(got.includes(famEmail) && got.includes(teacherEmail));
	assert.equal(new Set(got).size, got.length, 'one email per account');

	const staffOnly = `P2 staff ${stamp}`;
	const staffSaved = await upload(staffOnly, 'staff', { publish: true, email: true });
	assert.equal(staffSaved.emailed.families, 0, 'Staff only emails staff, never families');
	assert.ok((await sent(staffOnly)).includes(teacherEmail));
	assert.ok(!(await sent(staffOnly)).includes(famEmail));

	const gradeTitle = `P2 grade ${stamp}`;
	const mailed = await notifyDocument({ kind: 'file', audience: 'grade', grade: '2', title: gradeTitle, link: 'x' });
	assert.deepEqual(mailed, counts.grade['2']);

});

test('nothing emails on its own: not the schema, seeds, saves or visibility changes', () => {
	assert.doesNotMatch(read('packages/school/src/school-docs.ts'), /sendEmail|sendTemplate|notifyStaff|notifyDocument/, 'written documents never email by themselves');
	assert.doesNotMatch(read('packages/school/src/school-docs-schema.ts'), /sendEmail|sendTemplate|email_log/);
	assert.doesNotMatch(read('tests/e2e/seed.mjs'), /email: true/, 'the e2e seed never ticks the box');
	const docsForms = read('packages/school/src/docs-forms.ts');
	assert.match(docsForms, /const emailed = input\.publish && input\.email\n/, 'uploads email only when published with the box ticked');
	const review = read('portal/src/lib/pages/doc-review.ts');
	assert.match(review, /const emailed = form\.get\('email'\) === 'on'\n\t\t\t\t\? await notifyDocument/, 'native publish emails only when ticked');
	assert.equal((review.match(/notifyDocument\(/g) ?? []).length, 1, 'only the publish action emails');
	// The box is never pre-ticked.
	const box = read('portal/src/components/pages/documents/PublishEmail.astro');
	assert.match(box, /<input type="checkbox" name="email" value="on" data-mail-box \/>/);
	assert.doesNotMatch(box, /checked/);
});

test('readers never load comments; signed-out readers get a plain public page', () => {
	const docs = read('packages/school/src/school-docs.ts');
	const reader = docs.slice(docs.indexOf('export async function publishedDoc('), docs.indexOf('export async function publicDocExists('));
	assert.doesNotMatch(reader, /document_comments|docThreads/, 'the reader query never touches comments');
	const page = read('portal/src/pages/documents/[slug].astro');
	assert.doesNotMatch(page, /CommentRail|docThreads|thread/i);
	assert.match(page, /if \(!found \|\| !isPublic\(found\.doc\)\) return Astro\.redirect\(signInRedirect\(Astro\.url\)\)/, 'signed out: anything not Public goes to sign-in, saying nothing about it');
	const middleware = read('portal/src/middleware.ts');
	assert.match(middleware, /const publicDoc = !family && context\.request\.method === 'GET' && path\.startsWith\('\/documents\/'\) && await publicDocumentPath\(path\)/);
	assert.match(middleware, /publicFileExists\(/);
	assert.match(middleware, /publicDocExists\(/);
});

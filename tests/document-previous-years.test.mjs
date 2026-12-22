import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

// Documents, Phase 3 (handbook polish): "Previous years" on the reader lists the last published version
// per label, newest first, never drafts; each opens read-only at /documents/<slug>/v/<number> with a
// banner back to the current one, to exactly who may read the document today. /handbook (on the
// website and the portal) points at the portal's Student Handbook with a 302.
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const school = () => import('@tca/school');

const v = (number, status, label, publishedAt) => ({ id: `id-${number}`, documentId: 'd', number, label, status, createdFromId: '', publishedAt, publishedBy: '', createdAt: '', updatedAt: '' });

test('previous years: the last published version per label, newest first, never drafts or the current label', async () => {
	const { previousYears } = await school();
	const current = v(6, 'published', '2026–27 School Year', '2026-08-01T00:00:00.000Z');
	const versions = [
		v(1, 'archived', '2024–25 School Year', '2024-08-01T00:00:00.000Z'),
		v(2, 'archived', '2025–26 School Year', '2025-08-01T00:00:00.000Z'),
		v(3, 'archived', '2025–26 School Year', '2025-09-15T00:00:00.000Z'),
		v(4, 'archived', '', '2025-12-01T00:00:00.000Z'),
		v(5, 'archived', '2026–27 School Year', '2026-07-01T00:00:00.000Z'),
		current,
		v(7, 'draft', '2027–28 School Year', ''),
		v(8, 'archived', 'Never published', ''),
	];
	const list = previousYears(versions, current);
	assert.deepEqual(list.map((item) => item.number), [4, 3, 1], 'v3 wins 2025–26 over v2; the current label (2026–27) is left out; drafts and never-published versions never show');
	assert.deepEqual(previousYears(versions.slice(0, 1).concat(current), current).map((item) => item.number), [1]);
	assert.deepEqual(previousYears([current, v(7, 'draft', 'x', '')], current), [], 'a document with one published version has no previous years');
	assert.deepEqual(previousYears([v(1, 'archived', '2025–26', '2025-01-01T00:00:00.000Z'), v(2, 'archived', ' 2025–26 ', '2025-02-01T00:00:00.000Z')], null).map((item) => item.number), [2], 'labels match ignoring case and spaces');
});

test('a past version names its year', async () => {
	const { versionYear, pastVersionNote } = await school();
	assert.equal(versionYear('2025–26 School Year'), '2025–26');
	assert.equal(versionYear('2025-2026 School Year'), '2025–2026');
	assert.equal(versionYear('Spring edition'), 'Spring edition');
	assert.equal(pastVersionNote('Student Handbook', { label: '2025–26 School Year', number: 3 }), 'This is the 2025–26 handbook.');
	assert.equal(pastVersionNote('Visitor Policy', { label: '2025–26 School Year', number: 3 }), 'This is the 2025–26 Visitor Policy.');
	assert.equal(pastVersionNote('Visitor Policy', { label: '', number: 3 }), 'This is version 3 of the Visitor Policy.');
});

async function fresh(t) {
	const { db, dbReady } = await school();
	await dbReady();
	await db()`delete from documents`;
	t.after(async () => { await db()`delete from documents`; });
	return db();
}

dbtest('previous years come from the versions model; past versions open only while the document is published, to its audience', async (t) => {
	await fresh(t);
	const { createDoc, saveDocDraft, publishDocVersion, startDocDraft, setDocVersionLabel, docPreviousYears, pastDoc, publicPastDocExists, setDocAudience, publishedDoc } = await school();
	const doc = await createDoc({ title: 'Student Handbook', audience: 'families', by: 'a' });
	assert.ok(doc.ok);
	assert.equal(doc.slug, 'student-handbook');
	// v1 2024–25, v2 2025–26, v3 2025–26 (a fix), v4 2026–27 (current), v5 draft.
	const publish = async (versionId, label, body) => {
		await setDocVersionLabel(versionId, label);
		assert.ok((await saveDocDraft({ versionId, body: `# Welcome\n\n${body}`, by: 'a' })).ok);
		assert.ok((await publishDocVersion(versionId, 'a')).ok);
	};
	await publish(doc.versionId, '2024–25 School Year', 'Year one.');
	assert.deepEqual(await docPreviousYears(doc.id), [], 'one published version: no previous years');
	for (const [label, body] of [['2025–26 School Year', 'Year two.'], ['2025–26 School Year', 'Year two, fixed.'], ['2026–27 School Year', 'Year three.']]) {
		const draft = await startDocDraft(doc.id, 'a');
		assert.ok(draft.ok);
		await publish(draft.id, label, body);
	}
	const draft = await startDocDraft(doc.id, 'a');
	assert.ok(draft.ok);
	await setDocVersionLabel(draft.id, '2027–28 School Year');

	const previous = await docPreviousYears(doc.id);
	assert.deepEqual(previous.map((item) => [item.number, item.label]), [[3, '2025–26 School Year'], [1, '2024–25 School Year']], 'newest first, one per label, the draft never listed');
	assert.equal((await publishedDoc('student-handbook')).version.number, 4, 'the canonical reader is always the current published version');

	const past = await pastDoc('student-handbook', 3);
	assert.equal(past.version.number, 3);
	assert.equal(past.current.number, 4);
	assert.equal(past.version.body, '# Welcome\n\nYear two, fixed.');
	assert.ok(await pastDoc('student-handbook', 2), 'a superseded version of a year still opens at its address');
	assert.equal(await pastDoc('student-handbook', 4), null, 'the current version reads at /documents/<slug>, not as a past one');
	assert.equal(await pastDoc('student-handbook', 5), null, 'a draft never opens');
	assert.equal(await pastDoc('student-handbook', 99), null);
	assert.equal(await pastDoc('student-handbook', 0), null);
	assert.equal(await pastDoc('nope', 1), null);

	// Signed out: only a Public document's past versions get past sign-in.
	assert.equal(await publicPastDocExists('student-handbook', 3), false, 'Families and staff: signed out goes to sign-in');
	assert.ok((await setDocAudience(doc.id, 'public')).ok);
	assert.equal(await publicPastDocExists('student-handbook', 3), true);
	assert.equal(await publicPastDocExists('student-handbook', 5), false, 'never a draft');
	assert.equal(await publicPastDocExists('student-handbook', 4), false, 'the current version is /documents/<slug>');

	// A Public document with no published version (only drafts) shows nothing in the past.
	const fresh2 = await createDoc({ title: 'Unpublished', audience: 'public', by: 'a' });
	assert.equal(await publicPastDocExists(fresh2.slug, 1), false);
	assert.deepEqual(await docPreviousYears(fresh2.id), []);
});

test('the past-version page checks the shared rule, never loads comments or drafts, and the middleware lets only Public through signed out', () => {
	const page = read('portal/src/pages/documents/[slug]/v/[number].astro');
	assert.match(page, /pastDoc\(/);
	assert.match(page, /if \(!found \|\| !isPublic\(found\.doc\)\) return Astro\.redirect\(signInRedirect\(Astro\.url\)\)/);
	assert.match(page, /!canSee\(\{ kind: 'page', audience: found\.doc\.audience \}, family \? \{ id: family\.id, roles \} : null\)\) return new Response\(null, \{ status: 404 \}\)/);
	assert.match(page, /staff=\{false\}/, 'no staff links on a past version');
	assert.doesNotMatch(page, /CommentRail|docThreads|docVersions|thread/i);
	const reader = read('portal/src/components/pages/docs/DocReader.astro');
	assert.doesNotMatch(reader, /CommentRail|docThreads|thread/i);
	assert.match(reader, /See the current one\./);
	const docs = read('packages/school/src/school-docs.ts');
	const past = docs.slice(docs.indexOf('export async function pastDoc('), docs.indexOf('export async function publicPastDocExists('));
	assert.doesNotMatch(past, /document_comments|docThreads\(/, 'the past reader never touches comments');
	const middleware = read('portal/src/middleware.ts');
	assert.match(middleware, /publicPastDocExists\(decodeURIComponent\(past\[1\]\), Number\(past\[2\]\)\)/);
});

test('/handbook points at the portal’s Student Handbook (302, no copy on the website)', () => {
	const site = read('netlify.toml');
	for (const from of ['/handbook', '/handbook/']) {
		const block = new RegExp(`\\[\\[redirects\\]\\]\\s+from = "${from.replace(/\//g, '\\/')}"\\s+to = "https:\\/\\/portal\\.trinityclassical\\.academy\\/documents\\/student-handbook"\\s+status = 302\\s+force = true`);
		assert.match(site, block, `${from} redirects with a 302`);
	}
	assert.doesNotMatch(site, /handbook\.pdf/i);
	assert.match(read('portal/src/middleware.ts'), /=== '\/handbook' && context\.request\.method === 'GET'\) return context\.redirect\('\/documents\/student-handbook', 302\)/);
});

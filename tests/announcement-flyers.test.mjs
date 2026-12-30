import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Announcement flyers: one PDF, PNG or JPG per letter, in the flyer file store (a temp dir here).
// Sniffed by magic bytes, 4 MB cap, drafts only, no orphaned blobs, and families see a flyer
// only where the family Announcements page shows the letter. No email is sent (emailIt false).
const store = mkdtempSync(join(tmpdir(), 'tca-ann-flyers-'));
process.env.ADMISSIONS_STORE = 'file';
process.env.ADMISSIONS_DATA_DIR = store;
delete process.env.RESEND_API_KEY;
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const school = () => import('@tca/school');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const png = (size = 64) => { const bytes = new Uint8Array(size); bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return bytes; };
const jpg = (size = 64) => { const bytes = new Uint8Array(size); bytes.set([0xff, 0xd8, 0xff, 0xe0]); return bytes; };
const pdf = (size = 64) => { const bytes = new Uint8Array(size); bytes.set(new TextEncoder().encode('%PDF-1.7\n')); return bytes; };
const blobs = () => readdirSync(store).filter((name) => name.endsWith('.json'));
const keyFile = (key) => `${key.replaceAll('/', '__')}.json`;
const MB = 1024 * 1024;

test('sniffing accepts PDF, PNG and JPG by their bytes and rejects everything else', async () => {
	const { sniffAnnouncementFlyer } = await school();
	assert.equal(sniffAnnouncementFlyer(png()), 'image/png');
	assert.equal(sniffAnnouncementFlyer(jpg()), 'image/jpeg');
	assert.equal(sniffAnnouncementFlyer(pdf()), 'application/pdf');
	const exe = new Uint8Array(64); exe.set([0x4d, 0x5a, 0x90, 0x00]);
	assert.equal(sniffAnnouncementFlyer(exe), null, 'a Windows .exe renamed .pdf');
	const heic = new Uint8Array(64); heic.set(new TextEncoder().encode('\0\0\0\x18ftypheic'));
	assert.equal(sniffAnnouncementFlyer(heic), null, 'HEIC');
	assert.equal(sniffAnnouncementFlyer(new TextEncoder().encode('GIF89a......')), null, 'GIF');
	assert.equal(sniffAnnouncementFlyer(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null, 'SVG');
	assert.equal(sniffAnnouncementFlyer(new TextEncoder().encode('<html><script>alert(1)</script>')), null, 'HTML');
	const webp = new Uint8Array(64); webp.set(new TextEncoder().encode('RIFF\0\0\0\0WEBP'));
	assert.equal(sniffAnnouncementFlyer(webp), null, 'WebP is not offered for announcements');
	assert.equal(sniffAnnouncementFlyer(new Uint8Array(0)), null, 'empty');
	assert.equal(sniffAnnouncementFlyer(new Uint8Array([0x25, 0x50, 0x44, 0x46])), null, 'a truncated header');
});

test('flyer names are sanitized and carry the extension of the real type', async () => {
	const { flyerFileName } = await school();
	assert.equal(flyerFileName('Fall Family Night.pdf', 'application/pdf'), 'Fall Family Night.pdf');
	assert.equal(flyerFileName('../../etc/"evil"<script>.pdf', 'application/pdf'), 'evilscript.pdf');
	assert.equal(flyerFileName('C:\\Users\\me\\flyer.PNG', 'image/png'), 'flyer.png');
	assert.equal(flyerFileName('photo.pdf', 'image/jpeg'), 'photo.jpg', 'a JPG renamed .pdf is named for what it is');
	assert.equal(flyerFileName('', 'application/pdf'), 'flyer.pdf');
	assert.equal(flyerFileName('.hidden', 'image/png'), 'flyer.png');
	assert.equal(flyerFileName('名前.pdf', 'application/pdf'), 'flyer.pdf');
	assert.ok(flyerFileName(`${'a'.repeat(400)}.pdf`, 'application/pdf').length <= 180);
	assert.doesNotMatch(flyerFileName('a\r\nb";.pdf', 'application/pdf'), /["\r\n;]/);
});

test('the 4 MB cap and the error message', async () => {
	const { ANNOUNCEMENT_FLYER_MAX, ANNOUNCEMENT_THUMB_MAX, FLYER_TYPE_ERROR, UPLOAD_MAX_BYTES } = await school();
	assert.equal(ANNOUNCEMENT_FLYER_MAX, 4 * MB);
	assert.equal(ANNOUNCEMENT_THUMB_MAX, 1 * MB);
	assert.equal(UPLOAD_MAX_BYTES, 4 * MB);
	assert.equal(FLYER_TYPE_ERROR, 'Flyer must be a PDF, PNG or JPG under 4 MB.');
});

test('banner, event and calendar uploads are capped at 4 MB too (a Netlify function takes ~4.5 MB of file)', async () => {
	const { TOUR_DEFAULTS } = await import('../src/lib/admissions/defaults.ts');
	assert.equal(TOUR_DEFAULTS.flyerMaxBytes, 4 * MB, 'banner flyer (portal)');
	assert.match(read('portal/src/lib/pages/events.ts'), /file\.size > UPLOAD_MAX_BYTES/);
	assert.match(read('portal/src/lib/pages/calendar.ts'), /image\.size > UPLOAD_MAX_BYTES/);
	assert.match(read('portal/src/scripts/banner-preview.ts'), /const limit = 4 \* 1024 \* 1024/);
	for (const path of ['portal/src/lib/pages/events.ts', 'portal/src/lib/pages/calendar.ts', 'portal/src/lib/pages/website.ts', 'portal/src/scripts/banner-preview.ts', 'portal/src/components/pages/website/BannerEditor.astro', 'portal/src/components/pages/events/EventSheet.astro', 'portal/src/components/pages/calendar/ItemFields.astro']) {
		assert.doesNotMatch(read(path), /10 MB|10 \* 1024 \* 1024/, `${path} still says 10 MB`);
	}
});

test('storing checks the bytes and the size; a bad PDF preview is dropped, never an error', async () => {
	const { storeFlyerUpload, readFlyerBytes } = await school();
	const before = blobs().length;
	const tooBig = await storeFlyerUpload({ bytes: pdf(4 * MB + 1), name: 'big.pdf' });
	assert.deepEqual(tooBig, { ok: false, error: 'Flyer must be a PDF, PNG or JPG under 4 MB.' });
	const exe = new Uint8Array(64); exe.set([0x4d, 0x5a]);
	assert.equal((await storeFlyerUpload({ bytes: exe, name: 'flyer.pdf' })).ok, false);
	assert.equal(blobs().length, before, 'rejected files are not stored');
	const atCap = await storeFlyerUpload({ bytes: pdf(4 * MB), name: 'cap.pdf', thumb: png(1 * MB + 1) });
	assert.ok(atCap.ok, 'exactly 4 MB is allowed');
	assert.equal(atCap.thumbKey, null, 'a preview over 1 MB is dropped');
	const fakeThumb = await storeFlyerUpload({ bytes: pdf(), name: 'a.pdf', thumb: pdf() });
	assert.equal(fakeThumb.thumbKey, null, 'a preview that is not an image is dropped');
	const good = await storeFlyerUpload({ bytes: pdf(), name: 'a.pdf', thumb: png() });
	assert.ok(good.thumbKey);
	assert.equal((await readFlyerBytes(good.thumbKey)).contentType, 'image/png');
	const image = await storeFlyerUpload({ bytes: jpg(), name: 'photo.jpeg', thumb: png() });
	assert.equal(image.thumbKey, null, 'images need no preview');
	assert.equal(image.type, 'image/jpeg');
	assert.equal(image.name, 'photo.jpg');
});

async function guardian(t) {
	const { db } = await school();
	const id = randomUUID();
	await db()`insert into families (id, name, email, password_hash, roles) values (${id}, 'Flyer test', ${`flyer-${id}@example.com`}, '', ${['guardian']})`;
	t.after(async () => { await db()`delete from families where id = ${id}`; });
}
const base = { title: 'Fall Family Night', body: '<p>Join us Friday.</p>', audience: 'all', emailIt: false, inPortal: true };

dbtest('drafts attach, replace and remove a flyer without leaving blobs behind; delete draft removes it', async (t) => {
	const { db, dbReady, saveAnnouncement, deleteAnnouncement, listAdminAnnouncements } = await school();
	await dbReady();
	const start = blobs().length;
	const draft = await saveAnnouncement({ ...base, publish: false, flyer: { bytes: pdf(), name: 'night.pdf', thumb: png() }, flyerAlt: '  Friday,   6 PM ' });
	assert.ok(draft.ok);
	t.after(async () => { await db()`delete from announcements where id = ${draft.id}`; });
	let [row] = await db()`select flyer_key, flyer_name, flyer_type, flyer_size, flyer_alt, flyer_thumb_key from announcements where id = ${draft.id}`;
	assert.equal(row.flyer_type, 'application/pdf');
	assert.equal(row.flyer_name, 'night.pdf');
	assert.equal(row.flyer_size, 64);
	assert.equal(row.flyer_alt, 'Friday, 6 PM');
	assert.ok(blobs().includes(keyFile(row.flyer_key)) && blobs().includes(keyFile(row.flyer_thumb_key)));
	assert.equal(blobs().length, start + 2);
	const listed = (await listAdminAnnouncements()).find((item) => item.id === draft.id);
	assert.deepEqual(listed.flyer, { name: 'night.pdf', type: 'application/pdf', size: 64, alt: 'Friday, 6 PM', thumb: true });

	// Save with no new file keeps the flyer; the description can change.
	assert.ok((await saveAnnouncement({ ...base, id: draft.id, publish: false, flyerAlt: 'New words' })).ok);
	const kept = (await db()`select flyer_key, flyer_alt from announcements where id = ${draft.id}`)[0];
	assert.equal(kept.flyer_key, row.flyer_key);
	assert.equal(kept.flyer_alt, 'New words');

	// Replace: the old PDF and its preview are deleted.
	assert.ok((await saveAnnouncement({ ...base, id: draft.id, publish: false, flyer: { bytes: png(), name: 'night.png' } })).ok);
	const replaced = (await db()`select flyer_key, flyer_type, flyer_thumb_key from announcements where id = ${draft.id}`)[0];
	assert.notEqual(replaced.flyer_key, row.flyer_key);
	assert.equal(replaced.flyer_type, 'image/png');
	assert.equal(replaced.flyer_thumb_key, null);
	assert.ok(!blobs().includes(keyFile(row.flyer_key)) && !blobs().includes(keyFile(row.flyer_thumb_key)), 'old blobs deleted');
	assert.equal(blobs().length, start + 1);

	// A bad file changes nothing.
	const bad = await saveAnnouncement({ ...base, id: draft.id, publish: false, flyer: { bytes: new TextEncoder().encode('GIF89a......'), name: 'x.gif' } });
	assert.deepEqual(bad, { ok: false, error: 'Flyer must be a PDF, PNG or JPG under 4 MB.' });
	assert.equal((await db()`select flyer_key from announcements where id = ${draft.id}`)[0].flyer_key, replaced.flyer_key);

	// Remove.
	assert.ok((await saveAnnouncement({ ...base, id: draft.id, publish: false, removeFlyer: true, flyerAlt: 'ignored' })).ok);
	row = (await db()`select flyer_key, flyer_name, flyer_type, flyer_size, flyer_alt, flyer_thumb_key from announcements where id = ${draft.id}`)[0];
	assert.deepEqual(Object.values(row), [null, null, null, null, null, null]);
	assert.equal(blobs().length, start);

	// Delete draft deletes its flyer.
	assert.ok((await saveAnnouncement({ ...base, id: draft.id, publish: false, flyer: { bytes: jpg(), name: 'j.jpg' } })).ok);
	assert.equal(blobs().length, start + 1);
	await deleteAnnouncement(draft.id);
	assert.equal((await db()`select 1 from announcements where id = ${draft.id}`).length, 0);
	assert.equal(blobs().length, start);
});

dbtest('a sent letter keeps its flyer: attach, replace and remove are refused and leave no blob', async (t) => {
	const { db, dbReady, saveAnnouncement, deleteAnnouncement } = await school();
	await dbReady();
	await guardian(t);
	// Attach and publish in one go (portal only, so no email).
	const sent = await saveAnnouncement({ ...base, publish: true, flyer: { bytes: png(), name: 'flyer.png' }, flyerAlt: 'Flyer words' });
	assert.ok(sent.ok); assert.equal(sent.mailed, 0);
	t.after(async () => { await db()`delete from announcements where id = ${sent.id}`; });
	const [row] = await db()`select status, flyer_key, flyer_alt from announcements where id = ${sent.id}`;
	assert.equal(row.status, 'sent');
	const start = blobs().length;
	const attach = await saveAnnouncement({ ...base, id: sent.id, publish: false, flyer: { bytes: jpg(), name: 'new.jpg' } });
	assert.deepEqual(attach, { ok: false, error: 'This letter was already sent, so its flyer can’t change.' });
	assert.equal(blobs().length, start, 'the refused upload was deleted');
	assert.equal((await saveAnnouncement({ ...base, id: sent.id, publish: true, removeFlyer: true })).ok, false);
	// A stale Save on a sent letter (no flyer fields changed) still saves and keeps the flyer and its description.
	assert.ok((await saveAnnouncement({ ...base, id: sent.id, publish: false, flyerAlt: 'stale' })).ok);
	const after = (await db()`select status, flyer_key, flyer_alt from announcements where id = ${sent.id}`)[0];
	assert.deepEqual([after.status, after.flyer_key, after.flyer_alt], ['sent', row.flyer_key, 'Flyer words']);
	assert.ok(blobs().includes(keyFile(row.flyer_key)));
	await deleteAnnouncement(sent.id);
	assert.equal((await db()`select 1 from announcements where id = ${sent.id}`).length, 1, 'sent letters are not deleted');
	assert.ok(blobs().includes(keyFile(row.flyer_key)), 'and keep their flyer');
});

dbtest('a deleted draft is not recreated by a stale save, and its upload is not kept', async (t) => {
	const { dbReady, saveAnnouncement } = await school();
	await dbReady();
	const start = blobs().length;
	const outcome = await saveAnnouncement({ ...base, id: randomUUID(), publish: false, flyer: { bytes: png(), name: 'x.png' } });
	assert.equal(outcome.ok, false);
	assert.equal(blobs().length, start);
});

dbtest('flyer route: families see only what the Announcements page lists; staff preview drafts', async (t) => {
	const { db, dbReady, saveAnnouncement, announcementFlyerResponse, listAnnouncements } = await school();
	await dbReady();
	await guardian(t);
	const make = async (extra) => {
		const made = await saveAnnouncement({ ...base, ...extra, flyer: { bytes: pdf(), name: 'Night "flyer".pdf', thumb: png() } });
		assert.ok(made.ok);
		t.after(async () => { await db()`delete from announcements where id = ${made.id}`; });
		return made.id;
	};
	const draft = await make({ publish: false });
	const sent = await make({ publish: true });
	const prospective = await make({ publish: true, audience: 'prospective' });
	// Email-only with no email recipients configured here: emailIt true would send, so set it after.
	const emailOnly = await make({ publish: true });
	await db()`update announcements set in_portal = false, emailed = true where id = ${emailOnly}`;
	const family = { signedIn: true };
	const status = async (id, viewer) => (await announcementFlyerResponse(id, viewer)).status;

	assert.equal(await status(sent, { signedIn: false }), 404, 'signed out');
	assert.equal(await status(sent, { signedIn: false, staff: true }), 404, 'signed out, even on the staff route');
	assert.equal(await status(draft, family), 404, 'a draft');
	assert.equal(await status(emailOnly, family), 404, 'email only');
	assert.equal(await status(prospective, family), 404, 'prospective');
	assert.equal(await status('not-a-uuid', family), 404);
	assert.equal(await status(randomUUID(), family), 404);
	const listed = new Set((await listAnnouncements()).map((item) => item.id));
	for (const id of [draft, sent, prospective, emailOnly]) {
		assert.equal((await status(id, family)) === 200, listed.has(id), 'the route and the family list agree');
	}

	const response = await announcementFlyerResponse(sent, family);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), 'application/pdf');
	assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
	assert.match(response.headers.get('cache-control'), /^private/);
	assert.equal(response.headers.get('content-disposition'), 'inline; filename="Night flyer.pdf"');
	assert.deepEqual(new Uint8Array(await response.arrayBuffer()), pdf());
	const thumb = await announcementFlyerResponse(sent, { ...family, thumb: true });
	assert.equal(thumb.status, 200);
	assert.equal(thumb.headers.get('content-type'), 'image/png');

	const preview = await announcementFlyerResponse(draft, { signedIn: true, staff: true });
	assert.equal(preview.status, 200, 'staff preview works for drafts');
	assert.equal(preview.headers.get('content-type'), 'application/pdf');
	assert.equal((await announcementFlyerResponse(emailOnly, { signedIn: true, staff: true })).status, 200);

	// The family list carries the flyer for the letter page; old letters have none.
	const item = (await listAnnouncements()).find((entry) => entry.id === sent);
	assert.deepEqual(item.flyer, { name: 'Night flyer.pdf', type: 'application/pdf', size: 64, alt: '', thumb: true });
});

dbtest('a stored file whose bytes are not the recorded type is not served', async (t) => {
	const { db, dbReady, saveAnnouncement, announcementFlyerResponse } = await school();
	await dbReady();
	const made = await saveAnnouncement({ ...base, publish: true, flyer: { bytes: png(), name: 'p.png' } });
	t.after(async () => { await db()`delete from announcements where id = ${made.id}`; });
	await db()`update announcements set flyer_type = 'application/pdf' where id = ${made.id}`;
	assert.equal((await announcementFlyerResponse(made.id, { signedIn: true })).status, 404);
});

dbtest('the schema change is additive and idempotent; existing letters have no flyer', async (t) => {
	const { db, dbReady, listAnnouncements, listAdminAnnouncements } = await school();
	await dbReady();
	const id = randomUUID();
	// A letter as it was stored before flyers existed.
	await db()`insert into announcements (id, title, body, status, in_portal, sent_at) values (${id}, 'Old letter', '<p>Hi</p>', 'sent', true, now())`;
	t.after(async () => { await db()`delete from announcements where id = ${id}`; });
	const snapshot = async () => (await db()`select id, title, body, status, in_portal, audience, sign_off from announcements where id = ${id}`)[0];
	const before = await snapshot();
	// Re-apply the whole schema twice in fresh processes (dbReady once per process).
	for (let run = 0; run < 2; run++) {
		await db()`delete from settings where key = 'schema_version'`;
		execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import('@tca/school'); await m.dbReady(); await m.db().end();"], { env: process.env, cwd: new URL('..', import.meta.url).pathname, stdio: 'pipe' });
	}
	assert.deepEqual(await snapshot(), before, 'existing rows unchanged');
	const columns = await db()`select column_name, is_nullable, column_default from information_schema.columns where table_name = 'announcements' and column_name like 'flyer_%' order by column_name`;
	assert.deepEqual(columns.map((column) => column.column_name), ['flyer_alt', 'flyer_key', 'flyer_name', 'flyer_size', 'flyer_thumb_key', 'flyer_type']);
	assert.ok(columns.every((column) => column.is_nullable === 'YES' && column.column_default === null), 'nullable, no defaults (no table rewrite)');
	assert.equal((await listAnnouncements()).find((item) => item.id === id).flyer, null);
	assert.equal((await listAdminAnnouncements()).find((item) => item.id === id).flyer, null);
});

dbtest('the flyer route revalidates: an ETag from the stored key, and 304 without reading the blob again', async (t) => {
	const { db, dbReady, saveAnnouncement, announcementFlyerResponse } = await school();
	await dbReady();
	const made = await saveAnnouncement({ ...base, publish: true, flyer: { bytes: pdf(), name: 'n.pdf', thumb: png() } });
	t.after(async () => { await db()`delete from announcements where id = ${made.id}`; });
	const first = await announcementFlyerResponse(made.id, { signedIn: true });
	const etag = first.headers.get('etag');
	assert.match(etag, /^"[0-9a-f-]{36}"$/);
	const again = await announcementFlyerResponse(made.id, { signedIn: true, ifNoneMatch: etag });
	assert.equal(again.status, 304);
	assert.equal(again.headers.get('etag'), etag);
	for (const response of [first, again, await announcementFlyerResponse(randomUUID(), { signedIn: true })]) {
		assert.equal(response.headers.get('netlify-cdn-cache-control'), 'no-store', `no CDN copy (${response.status})`);
		assert.match(response.headers.get('cache-control'), /^private/);
	}
	assert.equal(await again.text(), '');
	const thumb = await announcementFlyerResponse(made.id, { signedIn: true, thumb: true });
	assert.notEqual(thumb.headers.get('etag'), etag, 'the preview has its own tag');
	assert.equal((await announcementFlyerResponse(made.id, { signedIn: true, ifNoneMatch: '"other"' })).status, 200);
	// Access is still checked first: no 304 for someone who may not see it.
	assert.equal((await announcementFlyerResponse(made.id, { signedIn: false, ifNoneMatch: etag })).status, 404);
	await db()`update announcements set status = 'draft' where id = ${made.id}`;
	assert.equal((await announcementFlyerResponse(made.id, { signedIn: true, ifNoneMatch: etag })).status, 404);
});

dbtest('an empty file part with a name is an error; no file part is fine', async (t) => {
	const { db, dbReady, saveAnnouncement } = await school();
	await dbReady();
	const empty = await saveAnnouncement({ ...base, publish: false, flyer: { bytes: new Uint8Array(0), name: 'empty.pdf' } });
	assert.deepEqual(empty, { ok: false, error: 'Flyer must be a PDF, PNG or JPG under 4 MB.' });
	const none = await saveAnnouncement({ ...base, publish: false, flyer: { bytes: new Uint8Array(0), name: '' } });
	assert.ok(none.ok);
	t.after(async () => { await db()`delete from announcements where id = ${none.id}`; });
});

test('the browser keeps flyer, preview and letter under what a Netlify function accepts', async () => {
	const { previewBudget, REQUEST_FILES_MAX } = await import('../portal/src/scripts/flyer-budget.ts');
	// 6 MB request (taken as 6,000,000 bytes, the stricter reading) after Base64 (4/3), less room for headers.
	assert.ok(REQUEST_FILES_MAX * 4 / 3 <= 5_900_000, 'files after Base64 leave room for the rest');
	assert.equal(previewBudget(100_000, 1_000), 1024 * 1024, 'small PDFs: the 1 MB preview cap');
	const big = 4 * MB;
	const budget = previewBudget(big, 80_000);
	assert.ok(budget >= 0 && big + budget + 80_000 <= REQUEST_FILES_MAX);
	assert.equal(previewBudget(big, 2_000_000), 0, 'no room: no preview, the PDF still goes');
});

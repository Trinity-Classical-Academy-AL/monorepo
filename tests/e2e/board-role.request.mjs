// The Board role over HTTP (docs/board-role-design.md). Run against a portal dev server on a
// disposable database (PORTAL_E2E_URL, DATABASE_URL and FAMILY_SESSION_SECRET shared with it).
// Seeds its own fake people (example.com) and removes them after. Sends nothing.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { db, dbReady, issueFamilySession, getFamily, hashPassword, schoolYearOf, shiftSchoolYear } from '@tca/school';
import { BOARD_ROUTES } from '../../portal/src/lib/board-access.ts';

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(process.env.DATABASE_URL).hostname), 'a local database only');
await dbReady();
const sql = db();
const stamp = randomUUID().slice(0, 8);
const people = {};
const cleanup = [];
const emailsBefore = (await sql`select count(*)::int as n from email_log`)[0].n;

async function person(key, name, roles) {
	const id = randomUUID(), email = `br-${key}-${stamp}@example.com`;
	await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${name}, ${email}, '', '', ${['prospect']})`;
	await getFamily(id);
	await sql`update family_emails set roles = ${roles}, verified_at = now() where email = ${email}`;
	people[key] = { id, email, cookie: issueFamilySession(id, email) };
	cleanup.push(async () => { await sql`delete from family_activity where family_id = ${id} or by = ${email}`; await sql`delete from family_emails where family_id = ${id}`; await sql`delete from families where id = ${id}`; });
	return people[key];
}

function client(key) {
	const jar = new Map([['tca_family_session', people[key].cookie]]);
	return async (path, data) => {
		const response = await fetch(base + path, { method: data ? 'POST' : 'GET', redirect: 'manual', headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, ...(data ? { body: new URLSearchParams(data) } : {}) });
		for (const cookie of response.headers.getSetCookie()) { const [name, value] = cookie.split(';')[0].split('='); jar.set(name, value); }
		const html = await response.text();
		const doc = parseHTML(html.includes('<html') ? html : `<html><body>${html}</body></html>`).document;
		return { status: response.status, location: response.headers.get('location'), type: response.headers.get('content-type') || '', html, doc, text: doc.body?.textContent.replace(/\s+/g, ' ').trim() ?? '', csrf: jar.get('tca_csrf') };
	};
}

let subject, boardMemberId, adminMemberId;
before(async () => {
	await person('board', 'Avery Board', ['board']);
	await person('board2', 'Blair Board', ['board']);
	await person('teacherboard', 'Toni Teacher', ['staff', 'board']);
	await person('admin', 'Alex Admin', ['admin']);
	await person('super', 'Sasha Super', ['admin', 'super_admin']);
	await person('onboard', 'Olly Onboard', ['admin', 'staff']);
	subject = await person('family', 'Fake Family', []);
	boardMemberId = randomUUID(); adminMemberId = randomUUID();
	await sql`insert into board_members (id, email, name) values (${boardMemberId}, ${people.board.email}, 'Avery Board'), (${adminMemberId}, ${people.onboard.email}, 'Olly Onboard')`;
	cleanup.push(async () => { await sql`delete from board_members where id in ${sql([boardMemberId, adminMemberId])} or email like ${`%-${stamp}@example.com`}`; await sql`delete from board_outbox where to_email like ${`%-${stamp}@example.com`}`; });
});
after(async () => { for (const fn of cleanup.reverse()) await fn(); await sql.end({ timeout: 1 }); });

const sample = (route) => route.replace('[id]', route.startsWith('/admin/families') || route.startsWith('/admin/prospects') ? subject.id : randomUUID()).replace('[key]', 'tour:nope');

test('board: every admin route answers by its verdict; refused pages are a 403 with the no-access page, never a redirect', async () => {
	const c = client('board');
	for (const [route, rule] of Object.entries(BOARD_ROUTES)) {
		const path = sample(route);
		const page = await c(path);
		if (rule.verdict === 'deny') {
			assert.equal(page.status, 403, `${path} should be 403, got ${page.status} ${page.location ?? ''}`);
			if (!path.startsWith('/admin/api/')) assert.ok(page.text.includes('You don’t have access to this page'), `${path} shows the no-access page`);
		} else if (route.startsWith('/admin/prospects')) {
			assert.equal(page.status, 301, path);
			assert.match(page.location, /\/admin\/families/);
		} else {
			assert.equal(page.status, 200, `${path} should open, got ${page.status} ${page.location ?? ''}`);
		}
	}
	const api = await c('/admin/api/places?q=x');
	assert.equal(api.status, 403);
	assert.match(api.type, /json/);
	assert.equal((await c('/admin/families?export=1')).status, 403, 'no CSV');
	// Board on a teacher: still no Admin page.
	const teacher = client('teacherboard');
	for (const path of ['/admin', '/admin/people', '/admin/announcements', '/admin/classes']) assert.equal((await teacher(path)).status, 403, path);
	assert.equal((await teacher('/admin/families')).status, 200);
});

test('board: nav shows Families, Applications and Board only; schedule and email preview are read only', async () => {
	const c = client('board');
	const page = await c('/admin/families');
	const links = [...page.doc.querySelectorAll('.shell-d nav a, .shell-d .nav a')].map((a) => a.getAttribute('href'));
	for (const href of ['/admin/families', '/admin/applications', '/admin/board']) assert.ok(links.includes(href), `nav has ${href}: ${links.join(' ')}`);
	for (const href of ['/admin', '/admin/people', '/admin/hiring', '/admin/announcements', '/admin/website', '/admin/classes', '/admin/calendar', '/admin/documents', '/admin/forms', '/admin/reenrollment', '/admin/classreach']) {
		assert.ok(!links.includes(href), `nav hides ${href}`);
	}
	assert.ok(!page.html.includes('Export CSV'));
	const schedule = await c('/admin/board');
	assert.equal(schedule.status, 200);
	assert.equal(schedule.doc.querySelectorAll('input[name="action"][value="order"], input[name="action"][value="override"]').length, 0, 'no rotation forms');
	assert.equal(schedule.doc.querySelector('a[href="/admin/board/members"]'), null, 'no Board members tab');
	const outbox = await c('/admin/board/outbox');
	assert.equal(outbox.status, 200);
	assert.ok(!outbox.html.includes('Preview today’s summary'));
	// Sign-in lands on Families.
	const landing = await c('/');
	assert.equal(landing.status, 303);
	assert.equal(new URL(landing.location, base).pathname, '/admin/families');
});

test('board: direct posts outside notes and Contacted are refused (403) and change nothing', async () => {
	const c = client('board');
	const { csrf } = await c(`/admin/families/${subject.id}`);
	const nameBefore = (await sql`select household_name from families where id = ${subject.id}`)[0].household_name;
	for (const [path, data] of [
		[`/admin/families/${subject.id}`, { action: 'family-name', name: 'Hijacked' }],
		[`/admin/families/${subject.id}`, { action: 'guardian', email: `x-${stamp}@example.com` }],
		[`/admin/families/${subject.id}`, { action: 'mark-enrolled', family: subject.id, year: '2027-28' }],
		[`/admin/families/${subject.id}`, { action: 'tour-start', family: subject.id }],
		[`/admin/families/${subject.id}`, { action: 'app-status', id: randomUUID(), status: 'accepted' }],
		[`/admin/families/${subject.id}`, { action: 'emailed', id: subject.id }],
		[`/admin/families/${subject.id}`, {}],
		['/admin/families', { action: 'child', family: subject.id, name: 'Kid' }],
		['/admin/families/merge', { action: 'merge' }],
		['/admin/families/remove', { action: 'remove' }],
		['/admin/board', { action: 'order', move: `in:${boardMemberId}` }],
		['/admin/board', { action: 'override', week: '2026-12-07', member: boardMemberId }],
		['/admin/board/outbox', { action: 'summary' }],
		['/admin/board/members', { action: 'add', name: 'Evil', email: `evil-${stamp}@example.com` }],
		['/admin/board/members', { action: 'switch', id: adminMemberId }],
		['/admin/board/members', { action: 'add-board-role', id: adminMemberId }],
		['/admin/board/members', { action: 'add-board-role-all' }],
		['/admin/board/members', { action: 'remove', id: adminMemberId }],
		// The emailed marker is Families-list only.
		['/admin/applications', { action: 'emailed', id: subject.id }],
		['/admin/inquiries', { action: 'email-account', id: subject.id }],
		['/admin/people', { action: 'toggle', email: people.board.email, role: 'admin', on: 'yes' }],
		['/admin/people', { action: 'add', email: `evil-${stamp}@example.com`, roles: 'admin' }],
		['/admin/applications', { action: 'status', id: randomUUID(), status: 'accepted' }],
		['/admin/inquiries', { action: 'autoreply', enabled: 'on' }],
		['/admin/announcements/preview', { action: 'note' }],
		// Review fix: an allowed action on the export URL must not return the CSV.
		['/admin/families?export=1&tab=all', { action: 'note', family: subject.id, note: '' }],
		['/admin/families?export=1', { action: 'note-edit', id: randomUUID(), note: 'x' }],
	]) {
		const result = await c(path, { csrf, ...data });
		assert.equal(result.status, 403, `${path} ${data.action ?? '(none)'} should be 403, got ${result.status}`);
	}
	assert.equal((await sql`select household_name from families where id = ${subject.id}`)[0].household_name, nameBefore);
	assert.deepEqual([...(await sql`select roles from family_emails where email = ${people.board.email}`)[0].roles], ['board'], 'no role change');
	assert.equal((await sql`select count(*)::int as n from board_members where email = ${`evil-${stamp}@example.com`}`)[0].n, 0);
	assert.equal((await sql`select count(*)::int as n from board_members where id = ${adminMemberId}`)[0].n, 1);
	assert.deepEqual([...(await sql`select roles from family_emails where email = ${people.onboard.email}`)[0].roles].sort(), ['admin', 'staff']);
});

test('board: clicking a family’s email link records “Opened email” (the emailed marker on Families); nothing is sent', async () => {
	const c = client('board');
	const { csrf } = await c('/admin/families');
	cleanup.push(async () => { await sql`delete from inquiry_activity where inquiry_id in (select id from inquiries where external_source = 'portal-account' and external_id = ${subject.id})`; await sql`delete from inquiries where external_source = 'portal-account' and external_id = ${subject.id}`; });
	// An account family: email-account (what ContactEmail posts with data-contact-account).
	const marked = await c('/admin/families', { csrf, action: 'email-account', id: subject.id });
	assert.equal(marked.status, 302, `email-account should go through, got ${marked.status} ${marked.text.slice(0, 200)}`);
	const [activity] = await sql`select a.kind, a.note, a.by from inquiry_activity a join inquiries i on i.id = a.inquiry_id where i.external_source = 'portal-account' and i.external_id = ${subject.id} and a.kind = 'emailed'`;
	assert.deepEqual({ ...activity }, { kind: 'emailed', note: 'Opened email', by: people.board.email });
	// An inquiry row: emailed. Through the middleware (not a 403); an unknown id is the page's own error.
	const inquiry = await c('/admin/families', { csrf, action: 'emailed', id: randomUUID() });
	assert.notEqual(inquiry.status, 403);
	assert.ok(inquiry.text.includes('Contact not found.'));
	const [{ id: inquiryId }] = await sql`select id from inquiries where external_source = 'portal-account' and external_id = ${subject.id}`;
	assert.equal((await c('/admin/families', { csrf, action: 'emailed', id: inquiryId })).status, 302);
	// Still refused on a family's own page, and nothing else new is allowed on Families.
	assert.equal((await c(`/admin/families/${subject.id}`, { csrf, action: 'emailed', id: inquiryId })).status, 403);
	assert.equal((await c('/admin/families', { csrf, action: 'mark-enrolled', family: subject.id })).status, 403);
	assert.equal((await sql`select count(*)::int as n from email_log`)[0].n, emailsBefore, 'no email sent');
});

test('board: an application opens read only, and its staff notes and pastoral reference are not in the page at all', async () => {
	const appId = randomUUID(), secret = `SECRET-NOTE-${stamp}`, refSecret = `SECRET-REF-${stamp}`;
	await sql`insert into applications (id, family_id, school_year, status, child_name, staff_notes, reference) values (${appId}, ${subject.id}, ${shiftSchoolYear(schoolYearOf(), 1)}, 'interview', 'Kid Sample', ${secret}, ${sql.json({ name: 'Pastor Ref', church: 'Ref Church', email: 'pastor@example.com', phone: '', status: 'received', notes: refSecret })})`;
	cleanup.push(async () => { await sql`delete from applications where id = ${appId}`; });
	const admin = await client('admin')(`/admin/applications?app=${appId}&tab=upcoming`);
	assert.ok(admin.html.includes(secret) && admin.html.includes(refSecret), 'admins see both (the test application is on the page)');
	for (const tab of ['upcoming', 'current', 'past']) {
		const page = await client('board')(`/admin/applications?app=${appId}&tab=${tab}`);
		assert.equal(page.status, 200);
		assert.ok(!page.html.includes(secret), `${tab}: no staff notes in the HTML`);
		assert.ok(!page.html.includes(refSecret), `${tab}: no reference notes in the HTML`);
		assert.ok(!page.html.includes('pastor@example.com'), `${tab}: no reference contact in the HTML`);
	}
});

test('board: adds notes, edits and deletes only their own, and clicks Contacted', async () => {
	const c = client('board'), other = client('board2');
	const self = `/admin/families/${subject.id}`;
	const { csrf } = await c(self);
	const added = await c(self, { csrf, action: 'note', family: subject.id, note: 'Called, left a voicemail.' });
	assert.equal(added.status, 302);
	const [mine] = await sql`select id from family_activity where family_id = ${subject.id} and by = ${people.board.email} and kind = 'note'`;
	assert.ok(mine);
	const theirsCsrf = (await other(self)).csrf;
	assert.equal((await other(self, { csrf: theirsCsrf, action: 'note', family: subject.id, note: 'Their note.' })).status, 302);
	const [theirs] = await sql`select id from family_activity where family_id = ${subject.id} and by = ${people.board2.email} and kind = 'note'`;
	// Own: edit and delete work.
	assert.equal((await c(self, { csrf, action: 'note-edit', id: mine.id, note: 'Called back.' })).status, 302);
	assert.equal((await sql`select note from family_activity where id = ${mine.id}`)[0].note, 'Called back.');
	// Another board member's: refused (an error on the page), unchanged. A forged parent id doesn't help.
	const edit = await c(self, { csrf, action: 'note-edit', id: theirs.id, note: 'Hijacked' });
	assert.equal(edit.status, 200);
	assert.equal((await sql`select note from family_activity where id = ${theirs.id}`)[0].note, 'Their note.');
	const del = await c('/admin/families', { csrf, action: 'note-delete', id: theirs.id, parent: subject.id });
	assert.equal(del.status, 200);
	assert.equal((await sql`select count(*)::int as n from family_activity where id = ${theirs.id}`)[0].n, 1);
	assert.equal((await c(self, { csrf, action: 'note-delete', id: mine.id })).status, 302);
	assert.equal((await sql`select count(*)::int as n from family_activity where id = ${mine.id}`)[0].n, 0);
	// Contacted: the note names them; no email.
	const contacted = await c(self, { csrf, action: 'contacted-note', family: subject.id });
	assert.equal(contacted.status, 302);
	const [note] = await sql`select note from family_activity where family_id = ${subject.id} and by = ${people.board.email} and note like 'Contacted by %'`;
	assert.match(note.note, /^Contacted by Avery Board on /);
});

test('admin (not super): rotation editing works; adding, Add Board role and removing board members are refused; there is no switch', async () => {
	const c = client('admin');
	const page = await c('/admin/board/members');
	assert.equal(page.status, 200);
	assert.ok(!page.html.includes('Switch to Board'));
	assert.ok(!page.html.includes('Add Board role'), 'no Add Board role buttons for a plain admin');
	const csrf = page.csrf;
	const add = await c('/admin/board/members', { csrf, action: 'add', name: 'Nope', email: `nope-${stamp}@example.com` });
	assert.equal(add.status, 200);
	assert.ok(add.text.includes('Only a super admin can add board members.'));
	for (const data of [{ action: 'add-board-role', id: adminMemberId }, { action: 'add-board-role-all' }]) {
		const refused = await c('/admin/board/members', { csrf, ...data });
		assert.equal(refused.status, 200);
		assert.ok(refused.text.includes('Only a super admin can give board members the Board role.'), data.action);
	}
	// The old switch action no longer exists: nothing happens.
	const sw = await c('/admin/board/members', { csrf, action: 'switch', id: adminMemberId });
	assert.equal(sw.status, 200);
	const rm = await c('/admin/board/members', { csrf, action: 'remove', id: boardMemberId });
	assert.ok(rm.text.includes('Only a super admin'));
	assert.equal((await sql`select count(*)::int as n from board_members where id in ${sql([boardMemberId, adminMemberId])}`)[0].n, 2);
	assert.deepEqual([...(await sql`select roles from family_emails where email = ${people.onboard.email}`)[0].roles].sort(), ['admin', 'staff'], 'unchanged');
	// People (where any role is granted) stays super admin only.
	const peoplePage = await c('/admin/people');
	assert.equal(peoplePage.status, 302);
	assert.equal(peoplePage.location, '/no-access');
	const grant = await c('/admin/people', { csrf, action: 'toggle', email: people.family.email, role: 'board', on: 'yes' });
	assert.equal(grant.status, 302);
	assert.deepEqual([...(await sql`select roles from family_emails where email = ${people.family.email}`)[0].roles], []);
	// The schedule: admins edit it.
	const [rotation] = await sql`select value from settings where key = 'board_rotation'`;
	const schedule = await c('/admin/board');
	assert.ok(schedule.doc.querySelector('input[name="action"][value="order"]'));
	const saved = await c('/admin/board', { csrf, action: 'order', move: `in:${boardMemberId}` });
	assert.equal(saved.status, 302);
	if (rotation) await sql`update settings set value = ${sql.json(rotation.value)} where key = 'board_rotation'`; else await sql`delete from settings where key = 'board_rotation'`;
});

test('super admin: roles shown as chips; Add as board member and Add Board role only ever add; a posted switch does nothing; no email', async () => {
	const c = client('super');
	const roles = async (email) => [...(await sql`select roles from family_emails where email = ${email}`)[0].roles].sort();
	const outboxCount = async () => (await sql`select count(*)::int as n from board_outbox where to_email like ${`%-${stamp}@example.com`}`)[0].n;
	const page = await c('/admin/board/members');
	assert.ok(page.text.includes('Add as board member'));
	assert.ok(!page.html.includes('Switch to Board'));
	assert.equal(page.doc.querySelector('input[name="action"][value="switch"]'), null);
	// Olly (Admin + Teacher, on the board, no Board yet): chips and an Add Board role button.
	const row = [...page.doc.querySelectorAll('.plist li')].find((li) => li.textContent.includes(people.onboard.email));
	assert.ok(row, 'Olly is listed');
	assert.deepEqual([...row.querySelectorAll('.role-chips .badge')].map((chip) => chip.textContent.trim()), ['Teacher', 'Admin']);
	assert.ok(row.querySelector(`input[name="action"][value="add-board-role"] ~ input[name="id"][value="${adminMemberId}"]`), 'Add Board role on their row');
	// Avery (Board already): a Board chip and no button.
	const averyRow = [...page.doc.querySelectorAll('.plist li')].find((li) => li.textContent.includes(people.board.email));
	assert.deepEqual([...averyRow.querySelectorAll('.role-chips .badge')].map((chip) => chip.textContent.trim()), ['Board']);
	assert.equal(averyRow.querySelector('input[name="action"][value="add-board-role"]'), null);
	assert.ok(page.text.includes('Add Board role to everyone on the list'));
	const csrf = page.csrf;
	const outboxBefore = await outboxCount();

	// A posted switch (the removed action): nothing happens, Admin stays.
	const sw = await c('/admin/board/members', { csrf, action: 'switch', id: adminMemberId });
	assert.equal(sw.status, 200);
	assert.deepEqual(await roles(people.onboard.email), ['admin', 'staff']);

	// Add Board role: adds Board, keeps Admin and Teacher; idempotent; no email.
	assert.equal((await c('/admin/board/members', { csrf, action: 'add-board-role', id: adminMemberId })).status, 302);
	assert.deepEqual(await roles(people.onboard.email), ['admin', 'board', 'staff']);
	assert.equal((await c('/admin/board/members', { csrf, action: 'add-board-role', id: adminMemberId })).status, 302);
	assert.deepEqual(await roles(people.onboard.email), ['admin', 'board', 'staff']);
	// Board on an admin changes nothing for them: Admin pages still open.
	people.onboard.cookie = issueFamilySession(people.onboard.id, people.onboard.email);
	assert.equal((await client('onboard')('/admin/announcements')).status, 200);
	assert.equal((await client('onboard')('/admin')).status, 200);

	// Add as board member on an existing account (a super admin): Board added, Super admin kept.
	assert.equal((await c('/admin/board/members', { csrf, action: 'add', name: 'Sasha Super', email: people.super.email })).status, 302);
	assert.deepEqual(await roles(people.super.email), ['admin', 'board', 'super_admin']);
	// Add as board member, a new person: Board only, one invite (logged, local).
	const newEmail = `br-new-${stamp}@example.com`;
	cleanup.push(async () => { await sql`delete from family_emails where email = ${newEmail}`; await sql`delete from families where email = ${newEmail}`; });
	assert.equal((await c('/admin/board/members', { csrf, action: 'add', name: 'Nico New', email: newEmail })).status, 302);
	assert.deepEqual(await roles(newEmail), ['board']);
	const [invite] = await sql`select subject, body_text, status from board_outbox where dedupe_key = ${`board-invite:${newEmail}`}`;
	assert.equal(invite.status, 'logged', 'local: logged, not sent');
	assert.match(invite.body_text, /with Board access/);

	// Everyone at once: the plain admin and the teacher get Board on top; no one loses anything; no account made for a member without one.
	const lonely = `br-noaccount-${stamp}@example.com`, adminId2 = randomUUID(), lonelyId = randomUUID();
	await sql`insert into board_members (id, email, name) values (${adminId2}, ${people.admin.email}, 'Alex Admin'), (${lonelyId}, ${lonely}, 'Lee Lonely')`;
	const invitesBefore = await outboxCount();
	const all = await c('/admin/board/members', { csrf, action: 'add-board-role-all' });
	assert.equal(all.status, 302);
	assert.match(all.location, /board-role-all=[1-9]\d*$/);
	assert.deepEqual(await roles(people.admin.email), ['admin', 'board']);
	assert.deepEqual(await roles(people.super.email), ['admin', 'board', 'super_admin']);
	assert.deepEqual(await roles(people.onboard.email), ['admin', 'board', 'staff']);
	assert.equal((await sql`select count(*)::int as n from family_emails where email = ${lonely}`)[0].n, 0);
	assert.equal(await outboxCount(), invitesBefore, 'Add Board role queues no email');
	const after = await c('/admin/board/members');
	assert.ok(!after.text.includes('Add Board role to everyone on the list'), 'nothing left to add');
	assert.ok(after.text.includes('No account'));
	// The only board emails: the two board invites from Add as board member (Sasha's existing account, Nico's new one), once per address.
	assert.equal(invitesBefore, outboxBefore + 2);
	assert.equal((await sql`select count(*)::int as n from email_log`)[0].n, emailsBefore, 'no email sent');
});

// Real sign-in with a password: the landing page comes from the person's own access, not the household's legacy roles.
async function passwordSignIn(email, password) {
	const jar = new Map();
	const keep = (response) => { for (const cookie of response.headers.getSetCookie()) { const [name, value] = cookie.split(';')[0].split('='); jar.set(name, value); } };
	const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
	const form = await fetch(`${base}/password?email=${encodeURIComponent(email)}`, { redirect: 'manual' });
	keep(form); await form.text();
	const response = await fetch(`${base}/password?email=${encodeURIComponent(email)}`, { method: 'POST', redirect: 'manual', headers: { cookie: cookie(), 'x-forwarded-for': `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` }, body: new URLSearchParams({ csrf: jar.get('tca_csrf'), password }) });
	keep(response); await response.text();
	return { status: response.status, path: response.headers.get('location') ? new URL(response.headers.get('location'), base).pathname : null, cookie: cookie() };
}

test('sign-in landing (password): board-only on Families, admin(+board) on Admin, teacher on Teacher, family at home, whatever the household’s legacy roles', async () => {
	const password = `pw-${stamp}-long-enough`;
	const hash = await hashPassword(password);
	const cases = [
		['land-board', ['prospect', 'admin'], ['board'], '/admin/families'],
		['land-board-plain', ['prospect'], ['board'], '/admin/families'],
		['land-adminboard', ['prospect'], ['admin', 'board'], '/admin'],
		['land-super', ['prospect', 'admin'], ['admin', 'super_admin', 'board'], '/admin'],
		['land-admin', ['prospect', 'admin'], ['admin'], '/admin'],
		['land-admin-nolegacy', ['prospect'], ['admin'], '/admin'],
		['land-teacher', ['prospect', 'staff'], ['staff'], '/staff'],
		['land-spouse', ['prospect', 'admin'], [], '/home'],
		['land-family', ['prospect'], [], '/home'],
	];
	for (const [key, household, roles, landing] of cases) {
		const { id, email } = await person(key, key, roles);
		await sql`update families set roles = ${household}, password_hash = ${hash}, email_verified_at = now() where id = ${id}`;
		await sql`update family_emails set password_hash = ${hash} where email = ${email}`;
		const signedIn = await passwordSignIn(email, password);
		assert.equal(signedIn.status, 303, `${key}: ${signedIn.status}`);
		assert.equal(signedIn.path, landing, key);
		// And the page opens for them (no bounce to no-access).
		const landed = await fetch(base + landing, { redirect: 'manual', headers: { cookie: signedIn.cookie } });
		assert.equal(landed.status, 200, `${key}: ${landing} opens, got ${landed.status} ${landed.headers.get('location') ?? ''}`);
		await landed.text();
	}
});

test('sign-in landing (finish account setup): board-only on Families, admin on Admin', async () => {
	for (const [key, roles, landing] of [['setup-board', ['board'], '/admin/families'], ['setup-admin', ['admin', 'board'], '/admin']]) {
		const { id, email } = await person(key, '', roles);
		await sql`update families set roles = ${['prospect', 'admin']} where id = ${id}`;
		const token = randomBytes(32).toString('base64url');
		await sql`insert into email_tokens (id, family_id, purpose, token_hash, expires_at, email, return_path) values (${randomUUID()}, ${id}, 'verify', ${createHash('sha256').update(token).digest('hex')}, now() + interval '1 hour', ${email}, '')`;
		cleanup.push(async () => { await sql`delete from email_tokens where family_id = ${id}`; });
		const form = await fetch(`${base}/setup?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
		const csrf = form.headers.getSetCookie().map((c) => c.split(';')[0].split('=')).find(([name]) => name === 'tca_csrf')?.[1];
		await form.text();
		assert.ok(csrf, `${key}: setup form`);
		const done = await fetch(`${base}/setup`, { method: 'POST', redirect: 'manual', headers: { cookie: `tca_csrf=${csrf}` }, body: new URLSearchParams({ token, csrf, firstName: 'Pat', lastName: key, password: `pw-${stamp}-long-enough` }) });
		// A page that navigates, not a Location header: Netlify would copy the token onto one.
		const page = await done.text();
		assert.equal(done.status, 200, key);
		assert.equal(done.headers.get('location'), null, key);
		assert.equal(new URL(page.match(/<a href="([^"]*)"/)[1]).pathname, landing, key);
	}
});

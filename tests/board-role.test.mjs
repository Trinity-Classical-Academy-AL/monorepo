import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

// The Board role (docs/board-role-design.md): a narrow slice of Admin for board members.
// Default deny: every /admin route needs an explicit verdict, and only the notes and Contacted
// actions get through for someone whose only access is Board.

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
after(async () => { if (process.env.DATABASE_URL) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });

const access = () => import('../portal/src/lib/board-access.ts');
const BOARD = ['prospect', 'board'];

/** Every route file under portal/src/pages/admin, as its URL pattern (/admin/families/[id]). */
function adminRoutes() {
	const pages = join(root, 'portal/src/pages');
	const out = [];
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else if (/\.(astro|ts)$/.test(name)) out.push(`/${relative(pages, path)}`.replace(/\.(astro|ts)$/, '').replace(/\/index$/, ''));
		}
	};
	walk(join(pages, 'admin'));
	return out.sort();
}

test('every admin route has an explicit Board verdict (a new route without one fails here)', async () => {
	const { BOARD_ROUTES } = await access();
	const routes = adminRoutes();
	assert.ok(routes.length > 30, 'found the admin routes');
	const missing = routes.filter((route) => !Object.hasOwn(BOARD_ROUTES, route));
	assert.deepEqual(missing, [], `routes with no Board verdict: ${missing.join(', ')}`);
	const stale = Object.keys(BOARD_ROUTES).filter((route) => !routes.includes(route));
	assert.deepEqual(stale, [], `verdicts for routes that no longer exist: ${stale.join(', ')}`);
	for (const [route, rule] of Object.entries(BOARD_ROUTES)) {
		assert.ok(['read', 'action', 'deny'].includes(rule.verdict), route);
		if (rule.verdict !== 'action') assert.equal(rule.actions, undefined, `${route}: only action routes list actions`);
	}
});

test('Board may open Families, a family, Applications, Inquiries, the schedule and the email preview; nothing else in Admin', async () => {
	const { boardAllows } = await access();
	const get = (path, search = '') => boardAllows({ path, method: 'GET', search: new URLSearchParams(search) });
	for (const path of ['/admin/families', `/admin/families/${randomUUID()}`, '/admin/applications', '/admin/inquiries', '/admin/board', '/admin/board/outbox', '/admin/prospects', `/admin/prospects/${randomUUID()}`]) {
		assert.equal(get(path), true, `${path} should open`);
	}
	for (const path of ['/admin', '/admin/people', '/admin/people/merge', '/admin/staff', '/admin/hiring', '/admin/hiring-file', '/admin/announcements', `/admin/announcements/${randomUUID()}`,
		`/admin/announcements/${randomUUID()}/flyer`, '/admin/announcements/preview', '/admin/website', '/admin/website/flyer', '/admin/calendar', '/admin/calendar/abc', '/admin/calendar/rsvps',
		'/admin/classes', '/admin/classreach', '/admin/documents', '/admin/forms', `/admin/forms/${randomUUID()}`, '/admin/groups', '/admin/reenrollment', '/admin/events', '/admin/tours',
		'/admin/board/members', '/admin/families/merge', '/admin/families/remove', '/admin/api/places', '/admin/applications-export', '/admin/inquiries-export', '/admin/tours-export',
		'/admin/event-guests-export', '/admin/nope', '/admin/families/x/y', '/adminx', '/admin/board/members/x']) {
		assert.equal(get(path), false, `${path} should be refused`);
	}
	// The families CSV export is a GET on an allowed page: refused.
	assert.equal(get('/admin/families', 'export=1&tab=all'), false);
	assert.equal(get('/admin/families', 'tab=prospects&family=abc'), true);
	// Trailing slash is the same page.
	assert.equal(get('/admin/families/'), true);
	assert.equal(get('/admin/people/'), false);
});

test('Board posts only notes and Contacted on Families and a family, plus the mailto "emailed" marker on Families; every other action and page is refused', async () => {
	const { boardAllows, BOARD_ACTIONS, BOARD_EMAILED_ACTIONS } = await access();
	const post = (path, action) => boardAllows({ path, method: 'POST', action, search: new URLSearchParams() });
	assert.deepEqual([...BOARD_ACTIONS].sort(), ['contacted', 'contacted-note', 'note', 'note-delete', 'note-edit']);
	// The background marker a family's mailto link posts (ContactEmail.astro): 'emailed' for an inquiry, 'email-account' for an account family. Always to /admin/families.
	assert.deepEqual([...BOARD_EMAILED_ACTIONS].sort(), ['email-account', 'emailed']);
	assert.match(read('portal/src/components/pages/families/ContactEmail.astro'), /body\.set\('action',link\.dataset\.contactAccount\?'email-account':'emailed'\)/);
	assert.match(read('portal/src/components/pages/families/ContactEmail.astro'), /fetch\('\/admin\/families',/);
	for (const action of [...BOARD_ACTIONS, ...BOARD_EMAILED_ACTIONS]) assert.equal(post('/admin/families', action), true, `/admin/families ${action}`);
	// A family's own page has no emailed handler: the marker is refused there.
	for (const action of BOARD_ACTIONS) assert.equal(post(`/admin/families/${randomUUID()}`, action), true, `/admin/families/[id] ${action}`);
	for (const action of BOARD_EMAILED_ACTIONS) assert.equal(post(`/admin/families/${randomUUID()}`, action), false, `/admin/families/[id] ${action} should be refused`);
	for (const path of ['/admin/families', `/admin/families/${randomUUID()}`]) {
		for (const action of ['mark-enrolled', 'child', 'remove-child', 'student', 'remove-student', 'guardian', 'family-name', 'join-answer', 'app-status', 'resend-classreach', 'to-hiring',
			'tour-start', 'tour-reply', 'tour-decline', 'tour-cancel', 'Emailed', 'emailed ', 'email', '', 'constructor', '__proto__', 'toString']) {
			assert.equal(post(path, action), false, `${path} ${action || '(none)'} should be refused`);
		}
	}
	// The marker on the CSV export address is still refused.
	assert.equal(boardAllows({ path: '/admin/families', method: 'POST', action: 'emailed', search: new URLSearchParams('export=1') }), false);
	for (const [path, action] of [['/admin/board', 'order'], ['/admin/board', 'override'], ['/admin/board/outbox', 'summary'], ['/admin/board/members', 'add'], ['/admin/board/members', 'switch'],
		['/admin/board/members', 'add-board-role'], ['/admin/board/members', 'add-board-role-all'], ['/admin/applications', 'emailed'], ['/admin/inquiries', 'emailed'],
		['/admin/board/members', 'remove'], ['/admin/applications', 'status'], ['/admin/applications', 'notes'], ['/admin/inquiries', 'autoreply'], ['/admin/inquiries', 'note'],
		['/admin/people', 'toggle'], ['/admin/people', 'add'], ['/admin/families/merge', 'merge'], ['/admin/families/remove', 'remove'], ['/admin/announcements/preview', 'note'], ['/admin/calendar', 'note']]) {
		assert.equal(post(path, action), false, `${path} ${action} should be refused`);
	}
	// Review fix: the CSV export is refused for every method (a POST with an allowed action used to fall through to it).
	assert.equal(boardAllows({ path: '/admin/families', method: 'POST', action: 'note', search: new URLSearchParams('export=1&tab=all') }), false);
	assert.equal(boardAllows({ path: '/admin/families', method: 'HEAD', search: new URLSearchParams('export=1') }), false);
	assert.match(read('portal/src/pages/admin/families.astro'), /if \(Astro\.url\.searchParams\.get\('export'\) === '1' && Astro\.request\.method === 'GET' && !limited\) return page\.exportResponse\(\);/);
	// Other methods are refused outright.
	assert.equal(boardAllows({ path: '/admin/families', method: 'PUT', action: 'note', search: new URLSearchParams() }), false);
	assert.equal(boardAllows({ path: '/admin/families', method: 'DELETE', action: 'note', search: new URLSearchParams() }), false);
});

test('boardOnly: Board without Admin; Admin (or super admin) is never limited; Board on a teacher adds, never unlocks Admin', async () => {
	const { boardOnly } = await access();
	assert.equal(boardOnly(['prospect', 'board']), true);
	assert.equal(boardOnly(['guardian', 'staff', 'board']), true);
	assert.equal(boardOnly(['prospect', 'admin', 'board']), false);
	assert.equal(boardOnly(['prospect', 'admin', 'super_admin']), false);
	assert.equal(boardOnly(['prospect', 'staff']), false);
	assert.equal(boardOnly([]), false);
});

test('boardActions keeps only the route’s Board handlers for a board-only person (Families adds the emailed marker)', async () => {
	const { boardActions } = await access();
	const handlers = { note: 1, 'note-edit': 2, 'note-delete': 3, 'contacted-note': 4, contacted: 5, 'mark-enrolled': 6, 'family-name': 7, 'tour-start': 8, emailed: 9, 'email-account': 10 };
	assert.deepEqual(Object.keys(boardActions(BOARD, handlers, '/admin/families')).sort(), ['contacted', 'contacted-note', 'email-account', 'emailed', 'note', 'note-delete', 'note-edit']);
	assert.deepEqual(Object.keys(boardActions(BOARD, handlers, '/admin/families/[id]')).sort(), ['contacted', 'contacted-note', 'note', 'note-delete', 'note-edit']);
	// An unknown route keeps nothing (default deny).
	assert.deepEqual(Object.keys(boardActions(BOARD, handlers, '/admin/nope')), []);
	assert.deepEqual(Object.keys(boardActions(['prospect', 'admin', 'board'], handlers, '/admin/families')).sort(), Object.keys(handlers).sort());
	assert.match(read('portal/src/lib/pages/families.ts'), /boardActions\(Astro\.locals\.roles \?\? \[\], \{[\s\S]*\}, '\/admin\/families'\)/);
	assert.match(read('portal/src/lib/pages/family.ts'), /boardActions\(Astro\.locals\.roles \?\? \[\], \{[\s\S]*\}, '\/admin\/families\/\[id\]'\)/);
});

test('the middleware sends every board-only /admin request through boardAllows and answers a 403, not a redirect', () => {
	const middleware = read('portal/src/middleware.ts');
		assert.match(middleware, /boardAllows\(\{ path, method: context\.request\.method, action, search: context\.url\.searchParams \}\)/);
	assert.match(middleware, /status: 403/);
	// The action is read from a copy of the body, so the page still gets the original.
	assert.match(middleware, /await postedAction\(context\.request\)/);
	assert.match(middleware, /request\.clone\(\)\.formData\(\)/);
	// The board check comes before the Admin redirect, and Admin keeps its own rules.
	assert.ok(middleware.indexOf('boardAllows(') < middleware.indexOf("if (path.startsWith('/admin') && !adminSession && !(boardSession && adminPath)) return context.redirect('/no-access')"));
	// Review fix: the Admin gate's board exception covers /admin and /admin/… only, not /adminX.
	assert.match(middleware, /const adminPath = path === '\/admin' \|\| path\.startsWith\('\/admin\/'\);/);
	// boardSession is boardOnly: a Board+Admin person is never in the Board branch.
	assert.match(middleware, /const boardSession = boardOnly\(context\.locals\.roles\);/);
	// The 403 page: no-access sets the status when it is shown for a refused page.
	assert.match(read('portal/src/pages/no-access.astro'), /Astro\.response\.status = 403/);
});

test('the pages board can open keep only the allowed handlers, and the schedule and members pages check roles themselves', () => {
	assert.match(read('portal/src/lib/pages/families.ts'), /runActions\(Astro, boardActions\(Astro\.locals\.roles \?\? \[\], \{/);
	assert.match(read('portal/src/lib/pages/family.ts'), /runActions\(Astro, boardActions\(Astro\.locals\.roles \?\? \[\], \{/);
	const board = read('portal/src/pages/admin/board.astro');
	assert.match(board, /const canEdit = roles\.includes\('admin'\)/);
	assert.match(board, /if \(!canEdit\) return \{ error: /);
	const members = read('portal/src/pages/admin/board/members.astro');
	for (const call of ['addBoardMember', 'addBoardRole', 'addBoardRoleToAll', 'removeBoardMember']) assert.match(members, new RegExp(`${call}\\(\\{.*superAdmin \\}\\)`), `${call} gets superAdmin`);
	assert.match(members, /Add as board member/);
	// Roles add up: each member's roles as chips, and one-click Add Board role (one, or everyone), for super admins only.
	assert.match(members, /member\.roles\.map\(/);
	assert.match(members, /Add Board role/);
	assert.match(members, /Add Board role to everyone on the list/);
	assert.match(members, /superAdmin && member\.hasAccount && !member\.board &&/);
	assert.doesNotMatch(members, /Make admin|Remove admin|name="admin"/);
});

test('application staff notes and the pastoral reference are never rendered for Board (not only hidden by CSS)', () => {
	const page = read('portal/src/pages/admin/applications.astro');
	assert.match(page, /\{!readOnly && <section class="sh-sec">\s*<h3 class="sh-k">Interview notes<\/h3>/);
	assert.match(page, /\{reference && !readOnly && <section class="sh-sec">/);
	assert.match(read('portal/src/lib/pages/applications.ts'), /const reference = selected && !boardOnly\(Astro\.locals\.roles \?\? \[\]\) \? await applicationReference\(selected\.id\) : null;/);
});

test('Switch to Board is gone: no button, no page action, no server function, no docs', async () => {
	const members = read('portal/src/pages/admin/board/members.astro');
	assert.doesNotMatch(members, /Switch to Board|switchBoardMemberToBoard|\bswitch:|value="switch"|removes their Admin access/);
	assert.doesNotMatch(read('packages/school/src/board.ts'), /switchBoardMemberToBoard|Switch to Board/);
	assert.doesNotMatch(read('packages/school/src/index.ts'), /switchBoardMemberToBoard/);
	const school = await import('../packages/school/src/board.ts');
	assert.equal(school.switchBoardMemberToBoard, undefined);
	for (const doc of ['docs/board-role-design.md']) assert.doesNotMatch(read(doc), /Switch to Board|switchBoardMemberToBoard/, doc);
	// Nothing on the members page removes a role except Remove from board (which removes Board only).
	assert.doesNotMatch(members, /on: false/);
});

test('sign-in landing uses the person’s own access (sessionAccess), on every path that signs someone in', () => {
	const helper = read('portal/src/lib/landing.ts');
	assert.match(helper, /const \{ roles \} = await sessionAccess\(familyId, email\)/);
	assert.match(helper, /landingAfterAuth\(cookies, roles, email\)/);
	for (const [file, call] of [
		['portal/src/pages/password.astro', /await signInLanding\(Astro\.cookies, result\.familyId, result\.email\)/],
		['portal/src/pages/setup.astro', /await signInLanding\(Astro\.cookies, family\.id, family\.email\)/],
		['portal/src/pages/auth/google/callback.ts', /await signInLanding\(cookies, family\.id, family\.sessionEmail\)/],
		['portal/src/dev/login.ts', /await signInLanding\(context\.cookies, String\(family\.id\), account\.email\)/],
	]) {
		const source = read(file);
		assert.match(source, call, file);
		// The household's legacy families.roles never pick the landing page.
		assert.doesNotMatch(source, /landingAfterAuth\([^)]*family\??\.roles/, file);
	}
	// The other sign-in-adjacent pages don't sign anyone in (no session cookie): reset, verify, forgot.
	for (const file of ['portal/src/pages/reset.astro', 'portal/src/pages/verify.ts', 'portal/src/pages/forgot.astro']) assert.doesNotMatch(read(file), /issueFamilySession/, file);
	// Already signed in and visiting / (or /password, /setup): the middleware uses the same access roles.
	assert.match(read('portal/src/middleware.ts'), /if \(family && context\.locals\.access\) family\.roles = context\.locals\.access\.roles/);
});

test('PERSON_ROLES has Board, and only People (super admin) and Board members (super admin) grant it', async () => {
	const { PERSON_ROLES } = await import('../packages/school/src/access.ts');
	const board = PERSON_ROLES.find((role) => role.value === 'board');
	assert.ok(board);
	assert.equal(board.label, 'Board');
	// Nothing else in the portal calls grantAccess or setPersonAccess with a role from the request.
	const middleware = read('portal/src/middleware.ts');
	assert.match(middleware, /\['\/admin\/people', '\/admin\/staff', '\/admin\/hiring'\]/);
	assert.match(read('portal/src/pages/admin/people.astro'), /grantAccess\(/);
});

test('nav: board-only sees one Board section (Families, Applications, Board); board + admin keeps all of Admin', async () => {
	const { navSections } = await import('../portal/src/lib/nav.ts');
	const sections = navSections({ roles: BOARD });
	const admin = sections.find((section) => section.key === 'admin');
	assert.ok(admin);
	assert.equal(admin.label, 'Board');
	assert.deepEqual(admin.items.map((item) => item.href), ['/admin/families', '/admin/applications', '/admin/board']);
	const hrefs = sections.flatMap((section) => section.items.map((item) => item.href));
	for (const href of ['/admin', '/admin/people', '/admin/hiring', '/admin/announcements', '/admin/website', '/admin/classes', '/admin/calendar', '/admin/documents', '/admin/forms', '/admin/classreach', '/admin/reenrollment', '/staff', '/finance']) {
		assert.ok(!hrefs.includes(href), `${href} hidden`);
	}
	const both = navSections({ roles: ['prospect', 'admin', 'super_admin', 'board'] }).find((section) => section.key === 'admin');
	assert.equal(both.label, 'Admin');
	assert.ok(both.items.some((item) => item.href === '/admin/people'));
	// Board on a teacher: Teacher section plus the Board section, still no Admin.
	const teacher = navSections({ roles: ['prospect', 'staff', 'board'] });
	assert.deepEqual(teacher.map((section) => section.label), ['Family', 'Teacher', 'Board']);
	// Board alone has no school inbox.
	const { inboxes } = await import('../portal/src/lib/nav.ts');
	assert.equal(inboxes({ roles: BOARD }).school, false);
});

test('board-only people land on Families', async () => {
	const { roleHome } = await import('../portal/src/lib/security.ts');
	assert.equal(roleHome(BOARD), '/admin/families');
	assert.equal(roleHome(['prospect', 'admin', 'board']), '/admin');
	assert.equal(roleHome(['prospect', 'staff', 'board']), '/admin/families');
});

test('the dev roles menu has a fake board account (example.com), seeded only by the local dev seed', async () => {
	const { DEV_ACCOUNTS } = await import('../packages/school/src/dev/accounts.ts');
	assert.ok(DEV_ACCOUNTS.board);
	assert.match(DEV_ACCOUNTS.board.email, /@example\.com$/);
	assert.deepEqual(DEV_ACCOUNTS.board.roles, ['board']);
	assert.match(read('scripts/dev/seed-rich.mjs'), /'board'/);
	// Production code never imports the dev accounts except the dev-only login.
	assert.doesNotMatch(read('portal/src/middleware.ts'), /dev\/accounts/);
});

test('notes: a board member edits and deletes only their own (mayChangeNote)', async () => {
	const { mayChangeNote } = await import('../packages/school/src/note-access.ts');
	const me = { email: 'Board1@Example.com', roles: BOARD };
	assert.equal(mayChangeNote('board1@example.com', me), true);
	assert.equal(mayChangeNote('someone@example.com', me), false);
	assert.equal(mayChangeNote('', { email: '', roles: BOARD }), false);
});

// ---- Database: Board members page actions and the invite ----

dbtest('Board members: add grants Board additively (new: Board only + one invite), Add Board role (one or all) never removes anything, no email; remove and the guards', async (t) => {
	if (!['localhost', '127.0.0.1', '::1'].includes(new URL(process.env.DATABASE_URL).hostname)) return t.skip('not a loopback database');
	const saved = { ...process.env };
	Object.assign(process.env, { DEV_LOCAL: '1', INQUIRY_AUTOREPLY: 'off' });
	delete process.env.RESEND_API_KEY;
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url) => { throw new Error(`no network in this test: ${url}`); };
	const school = await import('@tca/school');
	const { db, dbReady, addBoardMember, addBoardRole, addBoardRoleToAll, removeBoardMember, listBoardMembers, sessionAccess, setPersonAccess, grantAccess, saveRotationOrder, currentOnCall, deliverOutbox } = school;
	await dbReady();
	const sql = db();
	const stamp = randomUUID().slice(0, 8);
	const fresh = `board-role-new-${stamp}@example.com`, adminMember = `board-role-admin-${stamp}@example.com`, superMe = `board-role-super-${stamp}@example.com`, superMember = `board-role-keep-${stamp}@example.com`;
	const noAccount = `board-role-none-${stamp}@example.com`, existing = `board-role-existing-${stamp}@example.com`, adminAlias = `board-role-alias-${stamp}@example.com`;
	const roles = async (email) => [...(await sql`select roles from family_emails where email = ${email}`)[0].roles].sort();
	const outboxFor = async (emails) => (await sql`select count(*)::int as n from board_outbox where to_email in ${sql(emails)}`)[0].n;
	let savedRotation;
	const emailsBefore = (await sql`select count(*)::int as n from email_log`)[0].n;
	try {
		// Not a super admin: refused, nothing written.
		const refused = await addBoardMember({ name: 'Nope', email: fresh, by: 'admin@example.com', superAdmin: false });
		assert.equal(refused.ok, false);
		assert.equal((await sql`select count(*)::int as n from board_members where email = ${fresh}`)[0].n, 0);

		// A new person: an account with Board only, and one board invite (logged, local).
		const added = await addBoardMember({ name: 'Quinn Fresh', email: fresh, by: superMe, superAdmin: true });
		assert.ok(added.ok);
		assert.deepEqual(await roles(fresh), ['board'], 'Board only: never Admin');
		const member = (await listBoardMembers()).find((item) => item.email === fresh);
		assert.deepEqual([member.board, member.admin, member.roles], [true, false, ['board']]);
		const invites = await sql`select subject, body_text, status from board_outbox where dedupe_key = ${`board-invite:${fresh}`}`;
		assert.equal(invites.length, 1);
		assert.equal(invites[0].status, 'logged');
		assert.equal(invites[0].subject, 'You’re on the TCA portal as a board member');
		assert.match(invites[0].body_text, /Board access/);
		assert.doesNotMatch(invites[0].body_text, /Admin access/);
		const familyId = String((await sql`select family_id from family_emails where email = ${fresh}`)[0].family_id);
		assert.ok((await sessionAccess(familyId, fresh)).person.includes('board'));
		// Adding again sends no second invite.
		assert.ok((await addBoardMember({ name: 'Quinn Fresh', email: fresh, by: superMe, superAdmin: true })).ok);
		assert.equal((await sql`select count(*)::int as n from board_outbox where dedupe_key = ${`board-invite:${fresh}`}`)[0].n, 1);

		// An existing account (Super admin, Admin, Teacher, Finance): Add as board member ADDS Board and keeps every other role.
		await grantAccess({ email: existing, roles: ['super_admin', 'staff', 'finance'], by: 'test', notify: false });
		assert.ok((await addBoardMember({ name: 'Eve Existing', email: existing, by: superMe, superAdmin: true })).ok);
		assert.deepEqual(await roles(existing), ['admin', 'board', 'finance', 'staff', 'super_admin']);

		// An admin already on the board (the earlier flow): Add Board role adds Board, keeps Admin and Teacher, and every other sign-in email of theirs gets it too.
		await grantAccess({ email: adminMember, roles: ['admin', 'staff'], by: 'test', notify: false });
		const adminFamily = String((await sql`select family_id from family_emails where email = ${adminMember}`)[0].family_id);
		const personId = randomUUID();
		await sql`insert into family_people (id, family_id, name) values (${personId}, ${adminFamily}, 'Drew Admin')`;
		await sql`update family_emails set person_id = ${personId} where email = ${adminMember}`;
		await sql`insert into family_emails (id, family_id, email, person_id, roles, is_primary) values (${randomUUID()}, ${adminFamily}, ${adminAlias}, ${personId}, ${['admin', 'staff']}, false)`;
		const adminId = randomUUID();
		await sql`insert into board_members (id, email, name) values (${adminId}, ${adminMember}, 'Drew Admin')`;
		const [rotationBefore] = await sql`select value from settings where key = 'board_rotation'`;
		savedRotation = rotationBefore ? rotationBefore.value : null;
		await saveRotationOrder([adminId]);
		const rotationValue = (await sql`select value from settings where key = 'board_rotation'`)[0].value;
		assert.equal((await currentOnCall())?.id, adminId);
		assert.deepEqual((await listBoardMembers()).find((item) => item.id === adminId).roles, ['staff', 'admin']);
		// Not a super admin (an admin, or no flag): refused, nothing changes.
		for (const superAdmin of [false, undefined, 'true', 1]) {
			const notSuper = await addBoardRole({ id: adminId, by: 'admin@example.com', superAdmin });
			assert.equal(notSuper.ok, false, `superAdmin=${superAdmin}`);
		}
		assert.deepEqual(await roles(adminMember), ['admin', 'staff'], 'unchanged when refused');
		const outboxBefore = await outboxFor([adminMember, adminAlias, existing, superMember, noAccount]);
		const one = await addBoardRole({ id: adminId, by: superMe, superAdmin: true });
		assert.deepEqual(one, { ok: true, added: true });
		assert.deepEqual(await roles(adminMember), ['admin', 'board', 'staff'], 'Admin and Teacher stay; Board added');
		assert.deepEqual(await roles(adminAlias), ['admin', 'board', 'staff'], 'their other sign-in email too');
		// Idempotent: again is a no-op.
		assert.deepEqual(await addBoardRole({ id: adminId, by: superMe, superAdmin: true }), { ok: true, added: false });
		assert.deepEqual(await roles(adminMember), ['admin', 'board', 'staff']);
		// Access only: board list row, rotation and on-call as they were; board emails still accepted for them.
		assert.deepEqual((await sql`select id, email, name from board_members where id = ${adminId}`).map((row) => ({ ...row })), [{ id: adminId, email: adminMember, name: 'Drew Admin' }]);
		assert.deepEqual((await sql`select value from settings where key = 'board_rotation'`)[0].value, rotationValue);
		assert.equal((await currentOnCall())?.id, adminId, 'still on call');
		// Unknown or malformed ids: refused, nothing written.
		assert.equal((await addBoardRole({ id: randomUUID(), by: superMe, superAdmin: true })).ok, false);
		assert.equal((await addBoardRole({ id: "x' or 1=1 --", by: superMe, superAdmin: true })).ok, false);

		// Add Board role to everyone: a super admin on the board keeps Super admin; a member with no account is skipped (no account made, no email).
		await grantAccess({ email: superMember, roles: ['super_admin', 'staff'], by: 'test', notify: false });
		const superId = randomUUID(), noneId = randomUUID(), meId = randomUUID();
		await sql`insert into board_members (id, email, name) values (${superId}, ${superMember}, 'Dana Super'), (${noneId}, ${noAccount}, 'Nia None'), (${meId}, ${superMe}, 'Sam Super')`;
		await grantAccess({ email: superMe, roles: ['super_admin'], by: 'test', notify: false });
		assert.equal((await addBoardRoleToAll({ by: 'admin@example.com', superAdmin: false })).ok, false);
		assert.ok(!(await roles(superMember)).includes('board'), 'refused for a non-super admin');
		const all = await addBoardRoleToAll({ by: superMe, superAdmin: true });
		assert.ok(all.ok);
		assert.ok(all.added >= 2, `added ${all.added}`);
		assert.ok(all.noAccount >= 1);
		assert.deepEqual(await roles(superMember), ['admin', 'board', 'staff', 'super_admin'], 'Super admin kept');
		assert.deepEqual(await roles(superMe), ['admin', 'board', 'super_admin'], 'yourself too: additive, nothing removed');
		assert.deepEqual(await roles(adminMember), ['admin', 'board', 'staff']);
		assert.equal((await sql`select count(*)::int as n from family_emails where email = ${noAccount}`)[0].n, 0, 'no account made');
		const again = await addBoardRoleToAll({ by: superMe, superAdmin: true });
		assert.ok(again.ok);
		assert.equal((await listBoardMembers()).filter((item) => item.hasAccount && !item.board).length, 0, 'everyone with an account has Board');
		assert.deepEqual(await roles(superMember), ['admin', 'board', 'staff', 'super_admin'], 'idempotent');
		assert.equal(await outboxFor([adminMember, adminAlias, existing, superMember, noAccount]), outboxBefore, 'Add Board role queues no board email');
		// Board on an admin changes nothing for them: still an admin session, not limited.
		const { boardOnly } = await access();
		assert.equal(boardOnly((await sessionAccess(adminFamily, adminMember)).roles), false);
		const outboxId = randomUUID();
		await sql`insert into board_outbox (id, kind, dedupe_key, to_email, to_name, subject, body_text, status) values (${outboxId}, 'oncall-interview', ${`board-role-add:${stamp}`}, ${adminMember}, 'Drew Admin', 'Test', 'Test', 'queued')`;
		assert.equal(await deliverOutbox(outboxId), 'logged', 'a board member still receives board emails');

		// Remove: super admins only; takes Board away, leaves other access alone.
		const removeRefused = await removeBoardMember({ id: adminId, by: 'admin@example.com', superAdmin: false });
		assert.equal(removeRefused.ok, false);
		assert.equal((await sql`select count(*)::int as n from board_members where id = ${adminId}`)[0].n, 1);
		assert.ok((await removeBoardMember({ id: adminId, by: superMe, superAdmin: true })).ok);
		assert.equal((await sql`select count(*)::int as n from board_members where id = ${adminId}`)[0].n, 0);
		assert.deepEqual(await roles(adminMember), ['admin', 'staff']);
		// Add Board role on a removed member: refused.
		assert.equal((await addBoardRole({ id: adminId, by: superMe, superAdmin: true })).ok, false);

		// People: Board is a role like the others.
		assert.ok((await setPersonAccess({ email: adminMember, role: 'board', on: true, by: superMe })).ok);
		assert.ok((await roles(adminMember)).includes('board'));

		assert.equal((await sql`select count(*)::int as n from email_log`)[0].n, emailsBefore, 'no email was sent or logged as sent');
	} finally {
		globalThis.fetch = realFetch;
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		const emails = [fresh, adminMember, superMe, superMember, noAccount, existing, adminAlias];
		await sql`delete from board_outbox where to_email in ${sql(emails)} or dedupe_key = ${`board-role-add:${stamp}`}`;
		if (savedRotation === null) await sql`delete from settings where key = 'board_rotation'`;
		else if (savedRotation !== undefined) await sql`update settings set value = ${sql.json(savedRotation)} where key = 'board_rotation'`;
		await sql`delete from board_members where email in ${sql(emails)}`;
		await sql`delete from family_emails where email = ${adminAlias}`;
		await sql`update family_emails set roles = '{}', person_id = null where email in ${sql(emails)}`;
		await sql`delete from family_people where name = 'Drew Admin' and family_id in (select family_id from family_emails where email = ${adminMember})`;
	}
});

dbtest('review fixes: a student’s own sign-in is never made a board member; removing one of two board emails of the same person keeps their Board; remove keeps role order', async (t) => {
	if (!['localhost', '127.0.0.1', '::1'].includes(new URL(process.env.DATABASE_URL).hostname)) return t.skip('not a loopback database');
	const saved = { ...process.env };
	Object.assign(process.env, { DEV_LOCAL: '1', INQUIRY_AUTOREPLY: 'off' });
	delete process.env.RESEND_API_KEY;
	const { db, dbReady, getFamily, grantAccess, addBoardMember, addBoardRole, removeBoardMember, listBoardMembers } = await import('@tca/school');
	await dbReady();
	const sql = db();
	const stamp = randomUUID().slice(0, 8);
	const familyId = randomUUID(), childId = randomUUID(), personId = randomUUID();
	const parent = `rf-parent-${stamp}@example.com`, student = `rf-student-${stamp}@example.com`, work = `rf-work-${stamp}@example.com`;
	const roles = async (email) => [...(await sql`select roles from family_emails where email = ${email}`)[0].roles];
	try {
		await sql`insert into families (id, name, email, phone, password_hash, roles) values (${familyId}, 'RF Family', ${parent}, '', '', ${['prospect']})`;
		await getFamily(familyId);
		await sql`insert into children (id, family_id, name, grade, kind) values (${childId}, ${familyId}, 'Kid', '9', 'student')`;
		await sql`insert into family_emails (id, family_id, email, child_id, roles, is_primary) values (${randomUUID()}, ${familyId}, ${student}, ${childId}, '{}', false)`;
		// 1. A student's own sign-in: refused, nothing written, no invite; and the list never counts it as an account.
		const refused = await addBoardMember({ name: 'Kid', email: student, by: 'super@example.com', superAdmin: true });
		assert.equal(refused.ok, false);
		assert.match(refused.error, /student/i);
		assert.deepEqual(await roles(student), []);
		assert.equal((await sql`select count(*)::int as n from board_members where email = ${student}`)[0].n, 0);
		assert.equal((await sql`select count(*)::int as n from board_outbox where to_email = ${student}`)[0].n, 0);
		const stray = randomUUID();
		await sql`insert into board_members (id, email, name) values (${stray}, ${student}, 'Stray')`;
		const listed = (await listBoardMembers()).find((item) => item.id === stray);
		assert.deepEqual([listed.hasAccount, listed.board, listed.roles], [false, false, []]);
		await sql`delete from board_members where id = ${stray}`;

		// 2. One person, two board emails: removing one entry keeps Board while the other is still on the list.
		await sql`insert into family_people (id, family_id, name) values (${personId}, ${familyId}, 'RF Parent')`;
		await sql`update family_emails set person_id = ${personId} where email = ${parent}`;
		await sql`insert into family_emails (id, family_id, email, person_id, roles, is_primary) values (${randomUUID()}, ${familyId}, ${work}, ${personId}, '{}', false)`;
		await grantAccess({ email: parent, roles: ['staff', 'finance'], by: 'test', notify: false });
		const a = randomUUID(), b = randomUUID();
		await sql`insert into board_members (id, email, name) values (${a}, ${parent}, 'RF Parent'), (${b}, ${work}, 'RF Parent (work)')`;
		assert.ok((await addBoardRole({ id: a, by: 'super@example.com', superAdmin: true })).ok);
		assert.deepEqual(await roles(work), ['staff', 'finance', 'board']);
		assert.ok((await removeBoardMember({ id: b, by: 'super@example.com', superAdmin: true })).ok);
		assert.deepEqual(await roles(parent), ['staff', 'finance', 'board'], 'still on the board under their other email');
		// 3. Removing the last entry takes Board only, other roles keep their order.
		assert.ok((await removeBoardMember({ id: a, by: 'super@example.com', superAdmin: true })).ok);
		assert.deepEqual(await roles(parent), ['staff', 'finance']);
		assert.deepEqual(await roles(work), ['staff', 'finance']);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		await sql`delete from board_outbox where to_email in ${sql([parent, student, work])}`;
		await sql`delete from board_members where email in ${sql([parent, student, work])}`;
		await sql`delete from family_emails where family_id = ${familyId}`;
		await sql`delete from family_people where family_id = ${familyId}`;
		await sql`delete from children where family_id = ${familyId}`;
		await sql`delete from families where id = ${familyId}`;
	}
});

dbtest('sign-in landing: the person’s own access picks the page, whatever the household’s legacy roles say', async (t) => {
	if (!['localhost', '127.0.0.1', '::1'].includes(new URL(process.env.DATABASE_URL).hostname)) return t.skip('not a loopback database');
	const { db, dbReady, getFamily } = await import('@tca/school');
	const { signInLanding } = await import('../portal/src/lib/landing.ts');
	await dbReady();
	const sql = db();
	const stamp = randomUUID().slice(0, 8);
	const made = [];
	const cookies = (next) => { const jar = new Map(next ? [['tca_after_login', next]] : []); return { get: (key) => (jar.has(key) ? { value: jar.get(key) } : undefined), delete: (key) => jar.delete(key), set: (key, value) => jar.set(key, value), jar }; };
	async function account(key, household, person) {
		const id = randomUUID(), email = `land-${key}-${stamp}@example.com`;
		await sql`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${key}, ${email}, '', '', ${household})`;
		await getFamily(id);
		await sql`update family_emails set roles = ${person} where email = ${email}`;
		made.push(id);
		return { id, email };
	}
	try {
		const cases = [
			// [name, household legacy families.roles, person's own roles, landing]
			['board-only, household says admin', ['prospect', 'admin'], ['board'], '/admin/families'],
			['board-only, plain household', ['prospect'], ['board'], '/admin/families'],
			['board on a teacher', ['prospect'], ['staff', 'board'], '/admin/families'],
			['admin + board', ['prospect'], ['admin', 'board'], '/admin'],
			['super admin + board', ['prospect', 'admin'], ['admin', 'super_admin', 'board'], '/admin'],
			['admin', ['prospect', 'admin'], ['admin'], '/admin'],
			['admin whose household lacks it', ['prospect'], ['admin'], '/admin'],
			['teacher', ['prospect'], ['staff'], '/staff'],
			['teacher, household says staff', ['prospect', 'staff'], ['staff'], '/staff'],
			['family', ['prospect'], [], '/home'],
			['spouse of an admin household (no access of their own)', ['prospect', 'admin'], [], '/home'],
			['finance only', ['prospect'], ['finance'], '/home'],
		];
		for (const [name, household, person, landing] of cases) {
			const { id, email } = await account(name.replace(/\W+/g, '-'), household, person);
			assert.equal(await signInLanding(cookies(), id, email), landing, name);
		}
		// A page that asked for sign-in still wins, and the cookie is used once.
		const { id, email } = await account('next', ['prospect'], ['board']);
		const jar = cookies('/admin/applications');
		assert.equal(await signInLanding(jar, id, email), '/admin/applications');
		assert.equal(jar.jar.has('tca_after_login'), false);
		// An enrolled family lands on /g (stage from data, as the middleware decides).
		const enrolled = await account('enrolled', ['guardian'], []);
		const childId = randomUUID();
		const { schoolYearOf } = await import('@tca/school');
		await sql`insert into children (id, family_id, name, grade, kind) values (${childId}, ${enrolled.id}, 'Kid', '3', 'student')`;
		await sql`insert into enrollments (id, child_id, school_year, status) values (${randomUUID()}, ${childId}, ${schoolYearOf()}, 'enrolled')`;
		assert.equal(await signInLanding(cookies(), enrolled.id, enrolled.email), '/g');
	} finally {
		await sql`delete from enrollments where child_id in (select id from children where family_id in ${sql(made)})`;
		await sql`delete from children where family_id in ${sql(made)}`;
		await sql`delete from family_emails where family_id in ${sql(made)}`;
		await sql`delete from families where id in ${sql(made)}`;
	}
});

dbtest('family notes: a board member edits and deletes only their own; an admin any', async () => {
	const { db, dbReady, addFamilyNote, editFamilyNote, deleteFamilyNote } = await import('@tca/school');
	await dbReady();
	const sql = db();
	const familyId = randomUUID(), stamp = randomUUID().slice(0, 8);
	await sql`insert into families (id, name, email, phone, password_hash, roles) values (${familyId}, 'Note Family', ${`note-family-${stamp}@example.com`}, '', '', ${['prospect']})`;
	try {
		const board = { email: `board-a-${stamp}@example.com`, roles: BOARD };
		const other = `board-b-${stamp}@example.com`;
		const mine = await addFamilyNote(familyId, board.email, 'Called them.');
		const theirs = await addFamilyNote(familyId, other, 'Left a message.');
		const ids = await sql`select id, by from family_activity where family_id = ${familyId} order by at`;
		const mineId = String(ids.find((row) => row.by === board.email).id), theirsId = String(ids.find((row) => row.by === other).id);
		assert.ok(!('error' in mine) && !('error' in theirs));
		assert.ok(!('error' in await editFamilyNote({ id: mineId, familyId, note: 'Called them back.', actor: board })));
		assert.ok('error' in await editFamilyNote({ id: theirsId, familyId, note: 'Hijacked', actor: board }), 'another member’s note is refused');
		assert.ok('error' in await deleteFamilyNote({ id: theirsId, familyId, actor: board }), 'another member’s note is refused');
		assert.equal((await sql`select note from family_activity where id = ${theirsId}`)[0].note, 'Left a message.');
		assert.ok(!('error' in await deleteFamilyNote({ id: mineId, familyId, actor: board })));
		assert.equal((await sql`select count(*)::int as n from family_activity where id = ${mineId}`)[0].n, 0);
		assert.ok(!('error' in await deleteFamilyNote({ id: theirsId, familyId, actor: { email: 'admin@example.com', roles: ['admin'] } })));
	} finally {
		await sql`delete from family_activity where family_id = ${familyId}`;
		await sql`delete from family_emails where family_id = ${familyId}`;
		await sql`delete from families where id = ${familyId}`;
	}
});

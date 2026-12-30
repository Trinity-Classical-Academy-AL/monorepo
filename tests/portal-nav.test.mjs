import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AREA_KEYS, documentsHome, globalItems, inboxes, inItem, navSections, resolveArea } from '../portal/src/lib/nav.ts';

// Representative people: every area alone and the combinations that share pages.
const people = {
	visitor: ['prospect'],
	guardian: ['guardian'],
	student: ['student'],
	teacher: ['prospect', 'staff'],
	teacherParent: ['guardian', 'staff'],
	adminOnly: ['prospect', 'admin', 'super_admin'],
	adminTeacher: ['prospect', 'staff', 'admin'],
	adminParent: ['guardian', 'admin'],
	everything: ['guardian', 'staff', 'admin', 'super_admin', 'finance', 'developer'],
	finance: ['prospect', 'finance'],
	developer: ['prospect', 'developer'],
};
const inputs = Object.entries(people).flatMap(([who, roles]) => [false, true].map((flag) => [`${who}${flag ? '+applying' : ''}`, { roles, applying: flag, teaching: flag }]));

test('every tab in every area lands in that same area (the area-switch invariant)', () => {
	for (const [who, input] of inputs) {
		const sections = navSections(input);
		for (const section of sections) {
			for (const item of section.items) {
				// A sidebar click hands over the area it was in; the page must render in it.
				for (const path of [item.href, ...(item.match ?? [])]) {
					assert.equal(resolveArea(sections, path, section.key), section.key, `${who}: ${section.label} › ${item.label} (${path})`);
				}
			}
			// The area switcher opens each area's first tab. It lands in that area from any other area, even
			// before the switcher's own hint arrives (or with no script at all).
			for (const from of [undefined, ...sections.map((other) => other.key)]) {
				assert.equal(resolveArea(sections, section.items[0].href, from), section.key, `${who}: switch to ${section.label} from ${from}`);
			}
		}
	}
});

test('cross-area tools (Messages) keep whatever area the person is in', () => {
	for (const [who, input] of inputs) {
		const sections = navSections(input);
		for (const section of sections) {
			for (const tool of globalItems(input, section.key)) {
				for (const path of [tool.href, ...(tool.match ?? [])]) {
					assert.equal(resolveArea(sections, path, section.key), section.key, `${who}: ${tool.label} (${path}) from ${section.label}`);
				}
			}
			// Settings, 404 and other pages no tab claims keep the area too.
			for (const path of ['/account', '']) assert.equal(resolveArea(sections, path, section.key), section.key, `${who}: ${path || '404'} from ${section.label}`);
		}
	}
});

test('Messages is out of every area and routes to the person’s own inbox', () => {
	for (const [, input] of inputs) for (const section of navSections(input)) assert.ok(!section.items.some((item) => /\/messages$/.test(item.href) || item.label === 'Messages'), section.label);
	const href = (roles, area = 'family') => globalItems({ roles }, area).map((item) => item.href);
	assert.deepEqual(href(['student']), ['/s/messages']);
	assert.deepEqual(href(['guardian']), ['/g/messages']);
	assert.deepEqual(href(['prospect']), []);
	assert.deepEqual(href(['prospect', 'staff'], 'staff'), ['/staff/messages']);
	// Admins without Teacher still have the school's inbox.
	assert.deepEqual(href(['prospect', 'admin'], 'admin'), ['/staff/messages']);
	assert.deepEqual(href(['prospect', 'admin'], 'family'), ['/staff/messages']);
	assert.deepEqual(href(['prospect', 'finance'], 'finance'), []);
	// A teacher who is a parent: the family inbox from Family, the school's elsewhere; both count on the badge, and both highlight it.
	const [fromFamily] = globalItems({ roles: ['guardian', 'staff'] }, 'family');
	const [fromTeacher] = globalItems({ roles: ['guardian', 'staff'] }, 'staff');
	assert.equal(fromFamily.href, '/g/messages');
	assert.equal(fromTeacher.href, '/staff/messages');
	assert.deepEqual(fromTeacher.badge, ['/staff/messages', '/g/messages']);
	assert.deepEqual(fromTeacher.match, ['/g/messages']);
	assert.deepEqual(inboxes({ roles: ['guardian', 'admin'] }), { student: false, family: true, school: true });
	assert.deepEqual(inboxes({ roles: ['student', 'guardian'] }), { student: true, family: false, school: false });
});

test('deep links with no hint fall back to the page’s natural area', () => {
	const area = (roles, path, hint) => resolveArea(navSections({ roles }), path, hint);
	assert.equal(area(people.adminTeacher, '/staff/documents'), 'staff');
	assert.equal(area(people.adminTeacher, '/staff/documents/handbook'), 'staff');
	assert.equal(area(people.adminOnly, '/staff/documents'), 'admin');
	assert.equal(area(people.adminOnly, '/staff/documents/handbook'), 'admin');
	assert.equal(area(people.adminOnly, '/staff/messages'), 'admin');
	assert.equal(area(people.adminTeacher, '/staff/messages'), 'staff');
	assert.equal(area(people.guardian, '/g/messages'), 'family');
	assert.equal(area(people.adminTeacher, '/admin/forms'), 'admin');
	assert.equal(area(people.everything, '/finance/plans'), 'finance');
	assert.equal(area(people.everything, '/developer/emails/log'), 'developer');
	assert.equal(area(people.everything, '/account'), 'family');
	// Admin › Documents keeps Admin on the list and on a document; Teacher keeps Teacher.
	assert.equal(area(people.adminTeacher, '/staff/documents', 'admin'), 'admin');
	assert.equal(area(people.adminTeacher, '/staff/documents/handbook', 'admin'), 'admin');
	assert.equal(area(people.adminTeacher, '/staff/documents/handbook', 'staff'), 'staff');
	// A hint never moves someone onto a page another area owns outright, or into an area they don't have.
	assert.equal(area(people.adminTeacher, '/admin/families', 'staff'), 'admin');
	assert.equal(area(people.adminTeacher, '/staff/attendance', 'admin'), 'staff');
	assert.equal(area(people.adminOnly, '/staff/documents', 'staff'), 'admin');
	assert.equal(area(people.teacher, '/staff/documents', 'admin'), 'staff');
	assert.equal(area(people.teacher, '/account', 'nonsense'), 'family');
	assert.deepEqual([...AREA_KEYS], ['family', 'staff', 'admin', 'finance', 'developer']);
});

test('the layout resolves the area from the hint cookie and pins tools outside the area tabs', () => {
	const layout = readFileSync(new URL('../portal/src/layouts/PortalLayout.astro', import.meta.url), 'utf8');
	assert.match(layout, /resolveArea\(sections, current, Astro\.cookies\.get\(AREA_COOKIE\)/);
	assert.doesNotMatch(layout, /current\.startsWith\('\/staff/);
	assert.match(layout, /class="nav nav-tools"/);
	assert.match(layout, /data-portal-area=\{areaKey\}/);
	const shell = readFileSync(new URL('../portal/src/scripts/portal-shell.ts', import.meta.url), 'utf8');
	assert.match(shell, /const AREA_COOKIE = 'portal_area'/);
	assert.match(readFileSync(new URL('../portal/src/lib/nav.ts', import.meta.url), 'utf8'), /export const AREA_COOKIE = 'portal_area'/);
});

test('Admin has Documents (one list) and Forms (its own tab); written documents and the reader stay in the area they’re opened from', () => {
	const admin = navSections({ roles: people.adminTeacher }).find((section) => section.key === 'admin');
	const documents = admin.items.find((item) => item.label === 'Documents');
	const forms = admin.items.find((item) => item.label === 'Forms');
	assert.equal(documents.href, '/admin/documents');
	assert.equal(forms.href, '/admin/forms');
	assert.ok(admin.items.indexOf(forms) === admin.items.indexOf(documents) + 1, 'Forms sits right after Documents');
	// Only the right tab lights up.
	assert.ok(inItem(documents, '/staff/documents') && !inItem(forms, '/admin/documents') && inItem(forms, '/admin/forms') && !inItem(documents, '/admin/forms'));
	const area = (roles, path, hint) => resolveArea(navSections({ roles }), path, hint);
	for (const roles of [people.adminOnly, people.adminTeacher, people.adminParent, people.everything]) {
		for (const path of ['/admin/documents', '/admin/forms', '/admin/forms/abc', '/staff/documents', '/staff/documents/student-handbook', '/documents', '/documents/student-handbook']) {
			assert.equal(area(roles, path, 'admin'), 'admin', `${roles.join('+')} ${path} from Admin`);
		}
		// A bookmark with no hint at all never lands an admin-only person anywhere but Admin.
		if (!roles.includes('staff') && !roles.includes('guardian')) for (const path of ['/staff/documents/student-handbook', '/documents/student-handbook']) assert.equal(area(roles, path), 'admin', path);
	}
	// Teachers read at /documents; the review list is under the same tab.
	const teacher = navSections({ roles: people.teacher }).find((section) => section.key === 'staff');
	const teacherDocs = teacher.items.find((item) => item.label === 'Documents');
	assert.equal(teacherDocs.href, '/documents');
	assert.deepEqual(teacherDocs.match, ['/staff/documents']);
	assert.equal(area(people.adminTeacher, '/staff/documents/student-handbook', 'staff'), 'staff');
	assert.equal(area(people.teacherParent, '/documents', 'family'), 'family');
	assert.equal(area(people.teacherParent, '/documents', 'staff'), 'staff');
	assert.equal(area(people.adminParent, '/documents', 'family'), 'family');
	// Back links from a written document follow the area too.
	assert.equal(documentsHome(people.adminOnly), '/admin/documents');
	assert.equal(documentsHome(people.adminTeacher, 'admin'), '/admin/documents');
	assert.equal(documentsHome(people.adminTeacher, 'staff'), '/staff/documents');
	assert.equal(documentsHome(people.teacher, 'admin'), '/staff/documents');
});


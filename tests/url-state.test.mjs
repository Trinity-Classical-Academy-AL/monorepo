import test from 'node:test';
import assert from 'node:assert/strict';

// Drive the real browser module with a stub address bar and document.
const origin = 'http://portal.test';
globalThis.location = { href: `${origin}/admin/calendar?type=tour` };
globalThis.document = new EventTarget();
const { withClientState } = await import('../portal/src/scripts/url-state.ts');

const go = (path) => { location.href = origin + path; };
const fire = (name, fields = {}) => { const event = Object.assign(new Event(name), fields); document.dispatchEvent(event); return event; };
/** One ClientRouter navigation: preparation, the address bar moving, then the swap. */
function navigate(path, info) {
	const event = fire('astro:before-preparation', { to: new URL(origin + path), info });
	go(event.to.pathname + event.to.search);
	fire('astro:after-swap');
	fire('astro:page-load');
	return event.to.pathname + event.to.search;
}
const closeTo = (path) => { const url = withClientState(new URL(origin + path)); return url.pathname + url.search; };

test('Back then Forward over a just-opened sheet: closing it still goes to the closed URL', () => {
	go('/admin/calendar?type=tour');
	navigate('/admin/calendar?type=tour&new=2026-12-01');
	// Back and Forward are superseded before their swaps; the first navigation's late page-load lands meanwhile.
	go('/admin/calendar?type=tour');
	fire('astro:before-preparation', { to: new URL(location.href), navigationType: 'traverse' });
	fire('astro:page-load');
	go('/admin/calendar?type=tour&new=2026-12-01');
	fire('astro:before-preparation', { to: new URL(location.href), navigationType: 'traverse' });
	assert.equal(closeTo('/admin/calendar?type=tour'), '/admin/calendar?type=tour');
});

test('an instant confirmation closes back to its sheet without carrying confirm=1', () => {
	navigate('/admin/documents?doc=one');
	assert.equal(navigate('/admin/documents?doc=one&confirm=1', { portalDialog: true }), '/admin/documents?doc=one&confirm=1');
	assert.equal(closeTo('/admin/documents?doc=one'), '/admin/documents?doc=one');
});

test('typed client state (search) still carries through instant dialogs and back out', () => {
	navigate('/admin/people');
	go('/admin/people?q=ada'); // local search uses replaceState
	assert.equal(navigate('/admin/people?confirm=1', { portalDialog: true }), '/admin/people?confirm=1&q=ada');
	assert.equal(closeTo('/admin/people'), '/admin/people?q=ada');
	// A link that sets its own value wins.
	assert.equal(closeTo('/admin/people?q=bea'), '/admin/people?q=bea');
});

test('Forward to a rendered sheet, then Escape before that navigation swaps: it still closes', () => {
	navigate('/admin/families?tab=prospects&family=one');
	navigate('/admin/families?tab=prospects');
	// Forward moves the address bar and shows the sheet at once; its swap has not run yet.
	go('/admin/families?tab=prospects&family=one');
	assert.equal(closeTo('/admin/families?tab=prospects'), '/admin/families?tab=prospects');
	// A search typed meanwhile is still kept.
	go('/admin/families?tab=prospects&family=one&q=ada');
	assert.equal(closeTo('/admin/families?tab=prospects'), '/admin/families?tab=prospects&q=ada');
});

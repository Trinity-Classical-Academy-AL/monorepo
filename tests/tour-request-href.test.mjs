import { test } from 'node:test';
import assert from 'node:assert/strict';

// The Calendar's "tour request needs a time" links, and old RSVPs links, by what the tour is waiting on.
test('tour request links: a waiting request opens itself; any other tour opens the family’s current one', async () => {
	const { tourRequestHref } = await import('../portal/src/lib/pages/tour-request.ts');
	const link = (status, familyId = 'f1') => tourRequestHref({ id: 'h1', familyId, status });
	assert.equal(link('new'), '/admin/families?family=f1&tour=h1');
	assert.equal(link('contacted'), '/admin/families?family=f1&tour=h1');
	assert.equal(link('proposed'), '/admin/families?family=f1&tour=1');
	assert.equal(link('confirmed'), '/admin/families?family=f1&tour=1');
	assert.equal(link('new', ''), '/admin/calendar/rsvps?reply=h1', 'no portal account: the old RSVPs URL');
});

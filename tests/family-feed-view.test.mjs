import { test } from 'node:test';
import assert from 'node:assert/strict';

// The family Notes & Activity feed shows a short actor (not the full staff email on
// every row) and drops event text that only repeats the row's label.

test('feedActor: first name from an email, everything else unchanged', async () => {
	const { feedActor } = await import('../portal/src/lib/pages/families.ts');
	assert.equal(feedActor('michelle.taylor@trinityclassical.academy'), 'Michelle');
	assert.equal(feedActor(' MTaylor@Example.com '), 'Mtaylor');
	assert.equal(feedActor('jo-ann_smith@example.com'), 'Jo');
	assert.equal(feedActor('admin@example.com'), 'Admin');
	assert.equal(feedActor('netlify-forms'), 'netlify-forms');
	assert.equal(feedActor('Morgan Ellis'), 'Morgan Ellis');
	assert.equal(feedActor(''), '');
	assert.equal(feedActor('@example.com'), '@example.com');
});

test('eventDetail: boilerplate that repeats the label is dropped, real text kept', async () => {
	const { eventDetail } = await import('../portal/src/lib/pages/families.ts');
	assert.equal(eventDetail('contacted', 'Marked contacted', 'a@example.com', 'Marked contacted'), '');
	assert.equal(eventDetail('emailed', 'Opened email', 'a@example.com', 'Opened email'), '');
	assert.equal(eventDetail('imported', 'Imported', 'netlify-forms', 'Imported from netlify-forms'), '');
	assert.equal(eventDetail('merged', 'Families combined', 'a@example.com', 'Families combined'), '');
	assert.equal(eventDetail('contacted', 'Marked contacted', 'a@example.com', 'Spoke with family'), 'Spoke with family');
	assert.equal(eventDetail('imported', 'Imported', 'Formaloo', 'Formaloo status: Submitted'), 'Formaloo status: Submitted');
	assert.equal(eventDetail('imported', 'Imported', 'ClassReach', 'Imported from ClassReach: Ann (a@example.com). No email was sent.'), 'Imported from ClassReach: Ann (a@example.com). No email was sent.');
	// A staff note is always its own text, even if it happens to read like a label.
	assert.equal(eventDetail('note', 'Note', 'a@example.com', 'Note'), 'Note');
});

test('feedLabel: says what happened, no more', async () => {
	const { feedLabel, eventDetail } = await import('../portal/src/lib/pages/families.ts');
	assert.equal(feedLabel('emailed', 'a@example.com'), 'Opened email');
	assert.equal(feedLabel('contacted', 'a@example.com'), 'Marked contacted');
	assert.equal(feedLabel('imported', 'portal-account'), 'Added from portal account');
	assert.equal(eventDetail('imported', 'Added from portal account', 'portal-account', 'Imported from portal-account'), '');
	for (const source of ['formaloo', 'netlify-forms', 'ClassReach']) assert.equal(feedLabel('imported', source), 'Imported');
});

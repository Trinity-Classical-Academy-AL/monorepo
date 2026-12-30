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

test('oneEntryPerContact: one Mark contacted press shows once, as its note; nothing else folds', async () => {
	const { oneEntryPerContact } = await import('../portal/src/lib/pages/families.ts');
	const at = (seconds) => new Date(Date.UTC(2026, 11, 28, 18, 0, seconds)).toISOString();
	let n = 0;
	const item = (kind, seconds, note, extra = {}) => ({ id: String(++n), at: at(seconds), by: 'office@example.com', who: 'Office', label: kind, note, detail: kind === 'contacted' && note === 'Marked contacted' ? '' : note, kind, source: 'inquiry', parent: 'i1', editedAt: null, canChange: kind === 'note', ...extra });
	const ids = (items) => items.map((entry) => entry.id);

	// A press: the note (with what was typed), then a Marked contacted entry on each inquiry it marked.
	const note = item('note', 0, 'Contacted by Office on Dec 28, 2026 · Left a voicemail', { source: 'family', parent: 'f1' });
	const first = item('contacted', 1, 'Marked contacted'), second = item('contacted', 1, 'Marked contacted', { parent: 'i2' });
	assert.deepEqual(ids(oneEntryPerContact([second, first, note])), [note.id]);

	// Edits to the typed part keep the stamp, so the staff's wording is the one row; the note stays editable.
	const edited = { ...note, note: 'Contacted by Office on Dec 28, 2026 · Spoke with Mom instead', editedAt: at(600) };
	const [kept] = oneEntryPerContact([first, edited]);
	assert.deepEqual([kept.id, kept.note, kept.canChange], [note.id, edited.note, true]);
	// A note whose stamp was edited away isn't known to be the press: both stay, nothing lost.
	const rewritten = { ...note, note: 'Called, left a voicemail', editedAt: at(600) };
	assert.deepEqual(ids(oneEntryPerContact([first, rewritten])), [first.id, note.id]);

	// Two presses minutes apart stay two rows, each its own note.
	const later = item('note', 300, 'Contacted by Office on Dec 28, 2026'), laterEntry = item('contacted', 301, 'Marked contacted');
	assert.deepEqual(ids(oneEntryPerContact([laterEntry, later, first, note])), [later.id, note.id]);
	// A press marks each inquiry once: a second Marked contacted on the same inquiry (Mark replied) stays.
	const replied = item('contacted', 20, 'Marked contacted');
	assert.deepEqual(ids(oneEntryPerContact([replied, first, note])), [replied.id, note.id]);

	// Not folded: another person's entry, one long after, one with its own text, and plain notes / other events.
	const other = item('contacted', 2, 'Marked contacted', { by: 'ann@example.com', parent: 'i3' });
	const stale = item('contacted', 600, 'Marked contacted', { parent: 'i4' });
	const worded = item('contacted', 2, 'Spoke with family', { parent: 'i5' });
	const plain = item('note', 0, 'Contacted by phone? Not yet'), plainEntry = item('contacted', 1, 'Marked contacted', { by: 'bea@example.com' });
	const emailed = item('emailed', 1, 'Opened email', { detail: '' });
	const all = [stale, worded, other, plainEntry, emailed, plain, note];
	assert.deepEqual(ids(oneEntryPerContact(all)), ids(all));
	assert.equal(oneEntryPerContact(all).length, all.length);
});

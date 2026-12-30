import { test } from 'node:test';
import assert from 'node:assert/strict';

// New tour replies and new tour times start at the usual tour time: the active published tour schedule's.
test('default tour time: the active published tour schedule, else 9–10 AM', async () => {
	const { tourTimeFrom, FALLBACK_TOUR_TIME } = await import('../packages/school/src/tours/website.ts');
	const rule = (over = {}) => ({ type: 'tour', published: true, endsOn: '2027-06-30', start: '08:10', end: '09:00', ...over });
	const today = '2026-12-01';
	assert.deepEqual(tourTimeFrom([rule()], today), { start: '08:10', end: '09:00' });
	assert.deepEqual(tourTimeFrom([rule({ start: '08:10:00', end: '09:00:00' })], today), { start: '08:10', end: '09:00' }, 'HH:MM for the time inputs');
	assert.deepEqual(FALLBACK_TOUR_TIME, { start: '09:00', end: '10:00' });
	assert.deepEqual(tourTimeFrom([], today), FALLBACK_TOUR_TIME, 'no schedule');
	// Only a published campus tour schedule that is still running counts.
	assert.deepEqual(tourTimeFrom([rule({ published: false }), rule({ type: 'interview', start: '13:00' }), rule({ type: 'open_house', start: '18:00' }), rule({ endsOn: '2026-11-30', start: '07:00' })], today), FALLBACK_TOUR_TIME);
	assert.deepEqual(tourTimeFrom([rule({ endsOn: '2026-11-30', start: '07:00', end: '07:45' }), rule()], today), { start: '08:10', end: '09:00' }, 'an ended schedule is skipped');
	assert.deepEqual(tourTimeFrom([rule({ endsOn: today })], today), { start: '08:10', end: '09:00' }, 'still running on its last day');
});

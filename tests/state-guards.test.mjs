import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// State and side-effect guards (docs/audits/2026-11-28-state-edge-cases.md):
// decide on the server from current state, email on transitions, the past is quiet,
// and recipients match who can see the thing.
const dbtest = (name, fn) => test(name, { skip: !process.env.DATABASE_URL }, fn);
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const school = () => import('@tca/school');

async function family(t, extra = {}) {
	const { db } = await school();
	const id = randomUUID();
	const email = `guard-${id}@example.com`;
	await db()`insert into families (id, name, email, password_hash, roles) values (${id}, 'Guard test', ${email}, '', ${extra.roles ?? ['guardian']})`;
	t.after(async () => { await db()`delete from families where id = ${id}`; });
	return { id, email };
}
const mailsTo = async (email) => (await (await school()).db()`select template from email_log where recipient ilike ${'%' + email + '%'} order by at`).map((row) => String(row.template));

test('slotStarted and startedBy treat earlier dates and started times as past', async () => {
	const { slotStarted, startedBy, chicagoToday } = await school();
	assert.equal(slotStarted('2020-01-01', '09:00'), true);
	assert.equal(slotStarted('2099-01-01', '09:00'), false);
	assert.equal(startedBy('2027-01-01', '09:00', '2027-01-02'), true, 'an earlier date than the given today is past');
	assert.equal(startedBy('2027-01-03', '09:00', '2027-01-02'), false);
	const today = chicagoToday();
	assert.equal(startedBy(today, '00:00', today), true, 'today at midnight has started');
	assert.equal(startedBy(today, '23:59', today), slotStarted(today, '23:59'));
});

dbtest('document emails go only to households who can see the document, never merged households', async (t) => {
	const { db, dbReady, recipientPool, pickRecipients, schoolYearOf } = await school();
	await dbReady();
	const a = await family(t), b = await family(t), merged = await family(t), notEnrolled = await family(t);
	// Guardian means a child enrolled this year or next (access.ts), the same rule canSee uses.
	for (const [home, grade] of [[a, '5'], [b, '3'], [merged, '3']]) {
		const child = randomUUID();
		await db()`insert into children (id, family_id, kind, name, grade) values (${child}, ${home.id}, 'student', 'Kid', ${grade})`;
		await db()`insert into enrollments (id, child_id, school_year, grade, status) values (${randomUUID()}, ${child}, ${schoolYearOf()}, ${grade}, 'enrolled')`;
	}
	await db()`update families set merged_into_id = ${a.id} where id = ${merged.id}`;
	const pool = await recipientPool();
	const ids = (doc) => pickRecipients({ kind: 'file', ...doc }, pool).households.map((home) => home.id);
	assert.deepEqual(ids({ audience: 'family', familyId: a.id }), [a.id], 'a one-family document emails only that family');
	const grade = ids({ audience: 'grade', grade: '3' });
	assert.ok(grade.includes(b.id)); assert.ok(!grade.includes(a.id));
	const everyone = ids({ audience: 'everyone' });
	assert.ok(everyone.includes(a.id) && everyone.includes(b.id));
	assert.ok(!everyone.includes(merged.id), 'merged households are left out');
	assert.ok(!everyone.includes(notEnrolled.id), 'a household with no enrolled child is not a guardian');
	assert.deepEqual(ids({ audience: 'staff' }), [], 'Staff only never emails families');
});

dbtest('a sent announcement is never re-published, re-emailed or pulled back to draft by a stale form', async (t) => {
	const { db, dbReady, saveAnnouncement } = await school();
	await dbReady();
	await family(t);
	const base = { title: 'Guard announcement', body: '<p>Hello</p>', audience: 'everyone', emailIt: true };
	const draft = await saveAnnouncement({ ...base, publish: false });
	assert.equal(draft.ok, true);
	t.after(async () => { await db()`delete from announcements where id = ${draft.id}`; });
	assert.equal(draft.mailed, 0, 'a draft emails no one');
	const sent = await saveAnnouncement({ ...base, id: draft.id, publish: true });
	assert.ok(sent.ok && sent.mailed > 0, 'publishing emails once');
	const again = await saveAnnouncement({ ...base, id: draft.id, publish: true });
	assert.ok(again.ok); assert.equal(again.mailed, 0, 'a stale Publish does not email again');
	const back = await saveAnnouncement({ ...base, id: draft.id, publish: false, title: 'Fixed typo' });
	assert.ok(back.ok); assert.equal(back.mailed, 0);
	const [row] = await db()`select status, title from announcements where id = ${draft.id}`;
	assert.deepEqual([row.status, row.title], ['sent', 'Fixed typo'], 'Save draft on a sent announcement keeps it sent (the edit saves)');
	assert.equal((await saveAnnouncement({ ...base, id: randomUUID(), publish: true })).ok, false, 'a deleted announcement is not recreated by a stale tab');
});

dbtest('deleting a past event emails nobody; an upcoming one emails account and guest RSVPs once each', async (t) => {
	const { db, dbReady, deleteEvent } = await school();
	await dbReady();
	const fam = await family(t, { roles: ['prospect'] });
	const guest = `guest-${randomUUID()}@example.com`;
	const event = async (when) => {
		const id = randomUUID();
		await db().unsafe(`insert into events (id, title, starts_at, collect_rsvp) values ('${id}', 'Guard event', now() ${when}, true)`);
		await db()`insert into rsvps (id, event_id, family_id, head_count) values (${randomUUID()}, ${id}, ${fam.id}, 2)`;
		await db()`insert into event_guest_rsvps (id, event_id, name, email, head_count) values (${randomUUID()}, ${id}, 'Guest', ${guest}, 1)`;
		return id;
	};
	await deleteEvent(await event("- interval '2 days'"));
	assert.deepEqual(await mailsTo(fam.email), [], 'a past event is history');
	assert.deepEqual(await mailsTo(guest), []);
	await deleteEvent(await event("+ interval '2 days'"));
	assert.deepEqual(await mailsTo(fam.email), ['event.cancelled']);
	assert.deepEqual(await mailsTo(guest), ['event.cancelled'], 'legacy guest RSVPs hear too');
});

dbtest('changing an RSVP head count does not re-confirm, and the event limit holds', async (t) => {
	const { db, dbReady, setRsvp, saveAccountRsvp } = await school();
	await dbReady();
	const a = await family(t, { roles: ['prospect'] }), b = await family(t, { roles: ['prospect'] });
	const id = randomUUID();
	await db()`insert into events (id, title, starts_at, collect_rsvp, capacity) values (${id}, 'Limited', now() + interval '3 days', true, 5)`;
	t.after(async () => { await db()`delete from events where id = ${id}`; });
	const rsvp = (who, headCount) => setRsvp({ eventId: id, familyId: who.id, familyName: 'Guard', email: who.email, eventTitle: 'Limited', headCount });
	assert.equal((await rsvp(a, 2)).ok, true);
	assert.equal((await rsvp(a, 3)).ok, true);
	assert.deepEqual(await mailsTo(a.email), ['event.rsvp'], 'one confirmation, not one per save');
	const over = await saveAccountRsvp({ eventId: id, familyId: b.id, headCount: 3 });
	assert.equal(over.ok, false); assert.match(over.error, /2 spots are left/);
	assert.equal((await saveAccountRsvp({ eventId: id, familyId: b.id, headCount: 2 })).ok, true);
	assert.equal((await saveAccountRsvp({ eventId: id, familyId: a.id, headCount: 1 })).ok, true, 'lowering a head count always works');
});

dbtest('editing an upcoming event’s time tells RSVPs; title edits and past events don’t', async (t) => {
	const { db, dbReady, saveCalendarEvent } = await school();
	await dbReady();
	const fam = await family(t, { roles: ['prospect'] });
	const base = { type: 'gathering', title: 'Movable', date: '2099-03-05', start: '18:00', end: '19:00', allDay: false, audience: ['enrolled'], rsvp: true, capacity: '', location: 'Gym', description: '' };
	const saved = await saveCalendarEvent(base);
	t.after(async () => { await db()`delete from events where id = ${saved.id}`; });
	await db()`insert into rsvps (id, event_id, family_id, head_count) values (${randomUUID()}, ${saved.id}, ${fam.id}, 1)`;
	await saveCalendarEvent({ ...base, id: saved.id, title: 'Renamed' });
	assert.deepEqual(await mailsTo(fam.email), []);
	await saveCalendarEvent({ ...base, id: saved.id, start: '17:00' });
	assert.deepEqual(await mailsTo(fam.email), ['event.changed']);
});

dbtest('school-cancelled tour and interview times email only upcoming bookings, with the right template', async () => {
	const { notifyCancelledTours } = await import('../packages/school/src/tours/notifications.ts');
	const email = `cancel-${randomUUID()}@example.com`;
	const hold = (slot_date, slot_type) => ({ family_id: randomUUID(), family_name: 'Guard', email, slot_date, start_time: '09:00', end_time: '10:00', slot_type });
	assert.equal(await notifyCancelledTours([hold('2020-01-01', 'tour'), hold('2020-01-01', 'interview')]), 0, 'past times send nothing');
	assert.equal(await notifyCancelledTours([hold('2099-01-01', 'interview'), hold('2099-01-02', 'tour')]), 2);
	assert.deepEqual(await mailsTo(email), ['interview.school-cancelled', 'tour.school-cancelled']);
});

test('the rest of the rules are wired where the audit found them', () => {
	const holds = read('packages/school/src/tours/holds.ts');
	assert.match(holds, /slotStarted\(String\(current\.slot_date\)/, 'families can’t cancel a time that has started');
	assert.match(holds, /interview\.cancelled/, 'a family cancelling an interview gets the interview email');
	const calendar = read('packages/school/src/calendar.ts');
	assert.match(calendar, /slot\.type !== 'private_tour' \|\| families\.has\(slot\.id\)/, 'a requested time leaves the calendar with its booking');
	const slots = read('packages/school/src/tours/slots.ts');
	assert.match(slots, /notifyMovedBookings/, 'moving a booked time tells the family');
	const apps = read('packages/school/src/applications.ts');
	assert.match(apps, /if \(String\(current\.status\) === status\) return \{ ok: true \}/, 'same stage again is a no-op');
	assert.match(apps, /emailed_stages/, 'stage emails go once per application');
	assert.match(apps, /releaseInterview/, 'closing an application releases its interview time');
	assert.match(apps, /and status = 'pending' returning id/, 'signing an agreement enrolls only an open enrollment');
	// setChildEnrollment and markFamilyEnrolled share writeEnrollment: the same status again writes and emails nothing.
	assert.match(apps, /if \(prior && String\(prior\.status\) === input\.status\) return false;/, 'same enrollment status again sends nothing');
	const forms = read('packages/school/src/docs-forms.ts');
	assert.match(forms, /app\.status in \('interview', 'approved'\)/, 'a closed application closes its open forms');
	const hiring = read('packages/school/src/hiring.ts');
	assert.match(hiring, /current\.status === 'withdrawn'/);
	assert.match(hiring, /sentBefore\('Sent the full application'\)/);
	const access = read('packages/school/src/access.ts');
	// notify: false (board members): the board invite is their one email instead (board.ts).
	assert.match(access, /if \(added\.length(?: && input\.notify !== false)?\)/, 'only new access is announced');
	const classroom = read('packages/school/src/classroom.ts');
	assert.match(classroom, /absent_emailed/); assert.match(classroom, /missing_emailed/);
	const reserve = read('packages/school/src/scheduling/reserve.ts');
	assert.match(reserve, /startedBy\(String\(slot\.slot_date\)/, 'started times can’t be booked or confirmed');
	assert.match(reserve, /t\.slot_date >= \$\{input\.today\}::date/, 'a past booking stays as history');
	const del = read('portal/src/components/pages/calendar/DeleteItem.astro');
	assert.match(del, /const emails = !past && booked/, 'delete copy comes from the same rule as the send');
});

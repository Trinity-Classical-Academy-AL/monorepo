import { test } from 'node:test';
import assert from 'node:assert/strict';

const DAY = 86400000;
const now = Date.parse('2026-11-24T18:00:00Z');
const at = (days) => new Date(now - days * DAY).toISOString();
const row = (over = {}) => ({ key: 'k', account: null, name: 'Daniel Parker', emails: ['dp@example.com'], phone: '', stage: 'inquired', children: [], tour: '', inquiries: [], applications: [], updates: [], firstAt: at(30), lastAt: at(1), followUp: '', contactedAt: null, contactedBy: null, priorYear: false, alreadyFamily: false, ...over });
const inquiry = (over = {}) => ({ id: 'i1', contactType: 'inquiry', status: 'new', message: 'Tell us about next steps.', createdAt: at(1), contactedAt: null, ...over });
const app = (status, over = {}) => ({ id: 'a1', status, children: [{ name: 'Evelyn' }], updatedAt: at(1), fullApplication: null, ...over });

test('next step: one clear action per situation', async () => {
	const { nextStep } = await import('../portal/src/lib/next-step.ts');
	const step = (r, interview = null) => nextStep(r, interview, now, '2026-11-24');

	const reply = step(row({ inquiries: [inquiry()] }));
	assert.equal(reply.key, 'reply');
	assert.equal(reply.inquiryId, 'i1');
	assert.match(reply.primary.href, /^mailto:dp%40example\.com\?subject=/);
	assert.equal(reply.secondary.action, 'contacted');

	assert.equal(step(row({ inquiries: [inquiry({ contactType: 'teaching' })] })).key, 'hiring', 'teaching inquiries go to Hiring first');
	assert.equal(step(row({ stage: 'requested', applications: [app('requested')], inquiries: [inquiry()] })).key, 'invite', 'the application outranks a loose inquiry');
	assert.equal(step(row({ stage: 'interview', applications: [app('interview')] })).key, 'waiting');
	const upcoming = step(row({ stage: 'interview', applications: [app('interview')] }), { date: '2026-12-03', when: 'Dec 3' });
	assert.deepEqual([upcoming.title, upcoming.detail], ['Interview scheduled', 'Dec 3'], 'the title is the milestone; the date is its detail');
	const decide = step(row({ stage: 'interview', applications: [app('interview')] }), { date: '2026-11-20', when: 'Nov 20' });
	assert.deepEqual([decide.key, decide.title, decide.detail], ['decide', 'Interviewed', 'Nov 20']);
	assert.deepEqual([decide.primary.fields.status, decide.secondary.fields.status], ['approved', 'declined']);
	assert.equal(step(row({ stage: 'applied', applications: [app('application_submitted')] })).key, 'review');
	assert.equal(step(row({ stage: 'accepted', applications: [app('accepted')] })).key, 'resend');
	// Accepted with a portal account: the main button moves them to Enrolled (no email); resending the link is secondary.
	const accepted = step(row({ stage: 'accepted', account: { id: 'f1', tour: '' }, applications: [app('accepted')] }));
	assert.deepEqual([accepted.key, accepted.primary.label, accepted.primary.href, accepted.secondary.action], ['resend', 'Mark as enrolled', '?enroll=1', 'resend-classreach']);
	assert.equal(step(row({ stage: 'accepted', applications: [app('accepted')] })).primary.action, 'resend-classreach', 'no account: nothing to enroll yet');
	assert.equal(step(row({ stage: 'inquired', applications: [app('declined')] })).key, 'none', 'closed applications ask nothing');
	assert.equal(step(row({ stage: 'account', tour: 'Time requested' })).key, 'propose');
	assert.equal(step(row({ stage: 'account', tour: 'Time proposed: Thursday, December 3, 2026, 9:00 AM–10:00 AM' })).key, 'waiting', 'once we propose a time, it waits on the family');
	// The office can always change a proposed time (the family wrote back with another) or book it, from the family's own tour sheet.
	const account = { id: 'f1', tourId: 'h1' };
	assert.deepEqual(step(row({ stage: 'account', account, tour: 'Time proposed: Thursday, December 3, 2026, 9:00 AM–10:00 AM' })).primary, { kind: 'link', label: 'Change time', href: '?tour=1' });
	assert.deepEqual(step(row({ stage: 'account', account, tour: 'Time requested' })).primary, { kind: 'link', label: 'Propose a time', href: '?tour=1' });
	assert.equal(step(row({ stage: 'account', tour: 'Time proposed' })).primary.href, '/admin/calendar', 'no request id: the Calendar, which lists tour requests needing a time');
	assert.deepEqual(['title', 'detail'].map((key) => step(row({ stage: 'tour', tour: 'Booked Thu, Dec 3 · 9:00 AM' }))[key]), ['Tour scheduled', 'Thu, Dec 3 · 9:00 AM']);
	assert.equal(step(row({ stage: 'tour', tour: 'Booked Thu, Dec 3 · 9:00 AM' })).primary, undefined, 'a past or unknown booking has nothing to change');
	// A booked tour can be moved (the family asked for another time) from the same sheet.
	const booked = step(row({ stage: 'tour', account, tour: 'Booked Thursday, December 3, 2026, 9:00 AM–10:00 AM' }));
	assert.deepEqual([booked.key, booked.tone, booked.primary], ['waiting', 'wait', { kind: 'link', label: 'Change time', href: '?tour=1' }]);
	// A cancelled upcoming tour isn't a dead end: the office can propose or book again.
	const cancelled = step(row({ stage: 'account', account, tour: 'Cancelled: Thursday, December 3, 2026, 9:00 AM–10:00 AM' }));
	assert.deepEqual([cancelled.key, cancelled.tone], ['waiting', 'wait'], 'shown on the card, not counted as office work');
	assert.deepEqual([cancelled.title, cancelled.detail, cancelled.primary], ['Tour cancelled', 'Thursday, December 3, 2026, 9:00 AM–10:00 AM', { kind: 'link', label: 'Propose a time', href: '?tour=1' }]);
	assert.equal(step(row({ stage: 'account', inquiries: [inquiry()], account, tour: 'Cancelled: Thursday, December 3, 2026' })).key, 'reply', 'an unanswered message comes first');
	assert.equal(step(row({ inquiries: [inquiry({ status: 'contacted', contactedAt: at(20) })], lastAt: at(20) })).key, 'followup');
	assert.equal(step(row({ inquiries: [inquiry({ status: 'contacted', contactedAt: at(3) })], lastAt: at(3) })).key, 'none', 'recently contacted: wait');
	assert.equal(step(row({ stage: 'updates' })).title, 'Updates list');
	assert.equal(step(row({ stage: 'enrolled', inquiries: [inquiry()] })).key, 'none');
});

test('next step: staff can propose a tour to a prospect with none', async () => {
	const { nextStep, canProposeTour, stepProposesTour } = await import('../portal/src/lib/next-step.ts');
	const step = (r) => nextStep(r, null, now, '2026-11-24');
	const propose = { kind: 'link', label: 'Propose a tour time', href: '?tour=1' };

	// Michelle's case: a portal account, inquiries answered, no tour. Calm, but not a dead end.
	const quiet = step(row({ stage: 'account', account: { id: 'f1', tourId: null }, inquiries: [inquiry({ status: 'contacted', contactedAt: at(1) })] }));
	assert.deepEqual([quiet.key, quiet.tone, quiet.title, quiet.primary, quiet.secondary], ['none', 'done', 'Inquired', undefined, propose]);
	assert.ok(stepProposesTour(quiet));
	// Email-only families (an inquiry, or just the updates list) too.
	assert.deepEqual(step(row({ inquiries: [inquiry({ status: 'contacted', contactedAt: at(1) })] })).secondary, propose);
	assert.deepEqual(step(row({ stage: 'updates' })).secondary, propose);
	assert.ok(canProposeTour(row()) && canProposeTour(row({ stage: 'updates' })));

	// A past tour: they toured; another visit is a new tour.
	const toured = step(row({ stage: 'tour', account: { id: 'f1', tourId: null, tourDate: '2026-11-03' }, tour: 'Booked Tuesday, November 3, 2026, 8:10 AM–9:00 AM' }));
	assert.deepEqual([toured.key, toured.tone, toured.title, toured.detail, toured.secondary], ['none', 'done', 'Toured', 'Tuesday, November 3, 2026, 8:10 AM–9:00 AM', propose]);

	// Not for enrolled families or a family with a tour to change (it opens that tour instead).
	assert.equal(canProposeTour(row({ stage: 'enrolled' })), false);
	assert.equal(step(row({ stage: 'enrolled' })).secondary, undefined);
	for (const tour of ['Time requested', 'Time proposed: Thursday, December 3, 2026, 9:00 AM–10:00 AM', 'Booked Thursday, December 3, 2026, 8:10 AM–9:00 AM', 'Cancelled: Thursday, December 3, 2026']) {
		const r = row({ stage: 'account', account: { id: 'f1', tourId: 'h1', tourDate: '2026-12-03' }, tour });
		assert.equal(canProposeTour(r), false, tour);
		assert.ok(!stepProposesTour(step(r)), tour);
	}
	// Sarah's later state: she booked a published time herself (status new). The card shows it, with Change time.
	const selfBooked = step(row({ stage: 'tour', account: { id: 'f1', tourId: 'h1', tourDate: '2026-12-08' }, tour: 'Booked Tuesday, December 8, 2026, 8:10 AM–9:00 AM' }));
	assert.deepEqual([selfBooked.title, selfBooked.detail, selfBooked.primary], ['Tour scheduled', 'Tuesday, December 8, 2026, 8:10 AM–9:00 AM', { kind: 'link', label: 'Change time', href: '?tour=1' }]);
	// Busier states keep their own buttons (the Tour row offers the tour instead).
	const reply = step(row({ inquiries: [inquiry()] }));
	assert.equal(reply.key, 'reply');
	assert.ok(!stepProposesTour(reply) && canProposeTour(row({ inquiries: [inquiry()] })));
});

test('stage: the open application\'s own milestone, never "Applied" beside "Invite to interview"', async () => {
	const { buildDirectory, isProspect, stageLabel } = await import('../portal/src/lib/pages/families.ts');
	const { nextStep } = await import('../portal/src/lib/next-step.ts');
	const application = (status) => ({ id: `a-${status}`, familyId: null, email: `${status}@example.com`, name: 'Elena Wilson', status, children: [], answers: {}, submittedAt: at(5), updatedAt: at(2), fullApplication: null });
	const rows = buildDirectory([], [], [], now, ['requested', 'interview', 'approved', 'application_submitted', 'accepted'].map(application));
	const by = (status) => rows.find((r) => r.emails[0] === `${status}@example.com`);
	assert.deepEqual(['requested', 'interview', 'approved', 'application_submitted', 'accepted'].map((status) => stageLabel(by(status).stage)),
		['Interview requested', 'Interviewing', 'Approved', 'Applied', 'Accepted']);
	const elena = by('requested');
	assert.equal(nextStep(elena, null, now, '2026-11-24').key, 'invite');
	assert.ok(rows.every(isProspect));
});

test('Prospects: staff accounts and updates-list-only sign-ups stay on All', async () => {
	const { buildDirectory, isProspect } = await import('../portal/src/lib/pages/families.ts');
	const { nextStep, canProposeTour } = await import('../portal/src/lib/next-step.ts');
	const account = (over) => ({ id: over.email, email: over.email, emails: [over.email], name: over.name, householdName: '', phone: '', roles: [], children: [], tour: '', tourId: null, tourDate: null, enrolled: false, claimed: true, createdAt: at(40), lastSignInAt: at(1), ...over });
	const contact = (email, contactType) => ({ id: `i-${email}`, email, name: '', phone: '', message: 'Hello', contactType, status: 'new', createdAt: at(2), contactedAt: null, contactedBy: null, details: {}, priorYear: false, alreadyFamily: false });
	const rows = buildDirectory(
		[account({ email: 'board@example.com', name: 'Avery Lane', roles: ['board', 'admin', 'super_admin', 'staff'] }), account({ email: 'teach@example.com', name: 'Tess Teacher', roles: ['staff'] }), account({ email: 'fam@example.com', name: 'Pat Prospect', roles: ['prospect'] })],
		[contact('teach@example.com', 'teaching'), contact('news@example.com', 'newsletter'), contact('ask@example.com', 'inquiry')],
		[{ email: 'updates-0@example.com', createdAt: at(3), source: 'Website' }], now, []);
	const by = (email) => rows.find((r) => r.emails[0] === email);
	assert.equal(by('board@example.com').stage, 'staff');
	assert.equal(isProspect(by('board@example.com')), false, 'staff-only accounts are not prospects');
	assert.equal(nextStep(by('board@example.com'), null, now).key, 'none');
	assert.equal(canProposeTour(by('board@example.com')), false);
	assert.equal(by('updates-0@example.com').stage, 'updates');
	assert.equal(by('news@example.com').stage, 'updates', 'a newsletter-only inquiry is the updates list');
	assert.equal(isProspect(by('updates-0@example.com')), false);
	// Staff who wrote in about something real (here, teaching) stay visible with their action.
	assert.equal(by('teach@example.com').stage, 'account');
	assert.equal(nextStep(by('teach@example.com'), null, now).key, 'hiring');
	assert.ok(isProspect(by('teach@example.com')) && isProspect(by('ask@example.com')) && isProspect(by('fam@example.com')));
});

test('next step: detail is facts only (no explainer sentences)', async () => {
	const { nextStep } = await import('../portal/src/lib/next-step.ts');
	const step = (r, interview = null) => nextStep(r, interview, now, '2026-11-24');
	assert.equal(step(row({ stage: 'requested', applications: [app('requested')] })).detail, 'For Evelyn');
	assert.equal(step(row({ stage: 'interview', applications: [app('interview')] })).detail, '');
	assert.equal(step(row({ inquiries: [inquiry()] })).detail, '“Tell us about next steps.”');
	assert.equal(step(row({ stage: 'tour', account: { id: 'f1', tourId: 'h1', tourDate: '2026-12-08' }, tour: 'Booked Tuesday, December 8, 2026' })).detail, 'Tuesday, December 8, 2026', 'the booking itself');
	assert.equal(step(row({ stage: 'account', account: { id: 'f1', tourId: null } })).detail, '');
});

test('milestone: where the family is (the last thing that happened), never a command', async () => {
	const { milestone, nextStep } = await import('../portal/src/lib/next-step.ts');
	const label = (r, interview = null) => milestone(r, interview, '2026-11-24').label;
	assert.equal(label(row({ inquiries: [inquiry()] })), 'Inquired');
	assert.equal(label(row({ inquiries: [inquiry({ contactType: 'teaching' })] })), 'Teaching inquiry', 'a teaching inquiry and nothing else');
	assert.equal(label(row({ inquiries: [inquiry({ contactType: 'visit' })] })), 'Tour requested');
	assert.equal(label(row({ inquiries: [inquiry({ contactType: 'visit', status: 'confirmed' })] })), 'Tour scheduled');
	assert.equal(label(row({ stage: 'account', tour: 'Time requested' })), 'Tour requested');
	assert.equal(label(row({ stage: 'account', tour: 'Time proposed: Thursday, December 3' })), 'Tour proposed');
	assert.equal(label(row({ stage: 'tour', account: { id: 'f1', tourDate: '2026-12-08' }, tour: 'Booked Tuesday, December 8' })), 'Tour scheduled');
	assert.equal(label(row({ stage: 'tour', account: { id: 'f1', tourDate: '2026-11-03' }, tour: 'Booked Tuesday, November 3' })), 'Toured');
	assert.equal(label(row({ stage: 'requested', applications: [app('requested')] })), 'Interview requested');
	assert.equal(label(row({ inquiries: [inquiry({ contactType: 'interview' })] })), 'Interview requested', 'before the application syncs');
	assert.equal(label(row({ stage: 'interview', applications: [app('interview')] })), 'Invited to interview');
	assert.equal(label(row({ stage: 'interview', applications: [app('interview')] }), { date: '2026-12-03', when: 'Dec 3' }), 'Interview scheduled');
	assert.equal(label(row({ stage: 'interview', applications: [app('interview')] }), { date: '2026-11-20', when: 'Nov 20' }), 'Interviewed');
	assert.deepEqual(['approved', 'application_submitted', 'accepted'].map((status) => label(row({ applications: [app(status)] }))), ['Approved', 'Applied', 'Accepted']);
	assert.equal(label(row({ stage: 'enrolled', applications: [app('accepted')] })), 'Enrolled');
	assert.equal(label(row({ stage: 'staff', account: { id: 's1' } })), 'Staff');
	assert.equal(label(row({ stage: 'updates' })), 'Updates list');
	assert.equal(label(row({ stage: 'account', account: { id: 'f1', claimed: true } })), 'Signed up');
	// Daniel's case: an interview request and an open teaching inquiry. The milestone is the interview request;
	// the sheet's step (titled the same) keeps Invite to interview, with Move to Hiring one click away.
	const daniel = row({ stage: 'requested', applications: [app('requested')], inquiries: [inquiry({ id: 't1', contactType: 'teaching' }), inquiry({ id: 'i2', contactType: 'interview' })] });
	assert.equal(label(daniel), 'Interview requested');
	const step = nextStep(daniel, null, now, '2026-11-24');
	assert.deepEqual([step.key, step.title, step.primary.label, step.extra.label, step.extra.fields.id], ['invite', 'Interview requested', 'Invite to interview', 'Move to Hiring', 't1']);
	// The step's title is always the milestone (the sheet header badge says the same words).
	for (const r of [daniel, row({ inquiries: [inquiry()] }), row({ stage: 'account', tour: 'Time requested' }), row({ applications: [app('accepted')] })]) assert.equal(nextStep(r, null, now, '2026-11-24').title, label(r));
});

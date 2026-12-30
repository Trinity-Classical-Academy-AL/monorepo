import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// The Families list's Contact status: Not contacted, Email opened (a mailto click), Contacted.
after(async () => { if (process.env.DATABASE_URL) { const { db } = await import('@tca/school'); await db().end({ timeout: 1 }); } });
const directory = () => import('../portal/src/lib/pages/families.ts');
const DAY = 86400000, now = Date.parse('2026-12-28T18:00:00Z');
const at = (days) => new Date(now - days * DAY).toISOString();
const inquiry = (over = {}) => ({ id: 'i1', email: 'fam@example.com', name: 'Dana Fam', phone: '', message: 'Hello', contactType: 'inquiry', status: 'new', source: 'contact', externalSource: '', externalId: null, createdAt: at(5), contactedAt: null, contactedBy: null, details: {}, priorYear: false, alreadyFamily: false, ...over });
const account = (over = {}) => ({ id: 'f1', email: 'fam@example.com', emails: ['fam@example.com', 'second@example.com'], name: 'Dana Fam', householdName: '', phone: '', roles: ['prospect'], children: [], tour: '', tourId: null, tourDate: null, enrolled: false, claimed: true, createdAt: at(40), lastSignInAt: null, ...over });
const evidence = ({ contacted = {}, emailed = {}, families = {}, delivered = {} } = {}) => ({
	inquiries: new Map([...new Set([...Object.keys(contacted), ...Object.keys(emailed)])].map((id) => [id, { contacted: contacted[id] ?? [], emailed: emailed[id] ?? [] }])),
	families: new Map(Object.entries(families)), delivered: new Map(Object.entries(delivered)),
});
const build = async ({ accounts = [], inquiries = [], proof = {} }) => (await directory()).buildDirectory(accounts, inquiries, [], now, [], evidence(proof))[0];
const STAFF = 'michelle.taylor@school.org';

test('the three states, with date and who', async () => {
	const { contactDetail } = await directory();
	const { contactStateLabel } = await import('@tca/school');
	const read = (row) => [contactStateLabel(row.contact.state), contactDetail(row.contact)];
	assert.deepEqual(read(await build({ inquiries: [inquiry()] })), ['Not contacted', '']);
	const opened = await build({ inquiries: [inquiry()], proof: { emailed: { i1: [{ at: at(3), by: STAFF }, { at: at(1), by: STAFF }] } } });
	assert.deepEqual(read(opened), ['Email opened, not confirmed sent', '12/27/2026 · Michelle']);
	assert.deepEqual([opened.contactedAt, opened.contactedBy], [null, null], 'no "Last contacted" for an opened email');
	const contacted = await build({ inquiries: [inquiry({ status: 'contacted', contactedAt: at(2), contactedBy: STAFF })], proof: { contacted: { i1: [{ at: at(2), by: STAFF }] }, emailed: { i1: [{ at: at(1), by: STAFF }] } } });
	assert.deepEqual(read(contacted), ['Contacted', '12/26/2026 · Michelle'], 'a later opened email neither downgrades nor redates it');
});

test('legacy mailto-only rows read as opened and are still waiting on a reply', async () => {
	const { nextStep } = await import('../portal/src/lib/next-step.ts');
	const { unconfirmedInquiries } = await directory();
	const legacy = await build({ inquiries: [inquiry({ createdAt: at(20), status: 'contacted', contactedAt: at(16), contactedBy: STAFF })], proof: { emailed: { i1: [{ at: at(16), by: STAFF }] } } });
	assert.equal(legacy.contact.state, 'opened');
	assert.equal(legacy.contactedAt, null);
	assert.equal(legacy.followUp, 'overdue');
	assert.equal(nextStep(legacy, null, now).key, 'reply', 'not "No reply since …"');
	assert.deepEqual(unconfirmedInquiries(legacy), ['i1'], 'Mark contacted covers it');
});

test('Formaloo contacts are kept, whoever opens or opened an email', async () => {
	const imported = { externalSource: 'formaloo', externalId: 'x', status: 'contacted', contactedAt: at(9), contactedBy: 'Formaloo', details: { formalooStatus: 'Interview Held' } };
	const plain = await build({ inquiries: [inquiry(imported)] });
	assert.deepEqual(plain.contact, { state: 'contacted', at: at(9), by: 'Formaloo' });
	const clicked = await build({ inquiries: [inquiry(imported)], proof: { emailed: { i1: [{ at: at(1), by: STAFF }] } } });
	assert.deepEqual(clicked.contact, { state: 'contacted', at: at(9), by: 'Formaloo' }, 'opened since: unchanged');
	const overwritten = await build({ inquiries: [inquiry({ ...imported, contactedAt: at(1), contactedBy: STAFF })], proof: { emailed: { i1: [{ at: at(1), by: STAFF }] } } });
	assert.deepEqual(overwritten.contact, { state: 'contacted', at: null, by: 'Formaloo' }, 'an old click wrote over the date');
});

test('portal-sent email counts for any of the family’s addresses', async () => {
	const row = await build({ accounts: [account()], proof: { delivered: { 'second@example.com': at(4) } } });
	assert.deepEqual(row.contact, { state: 'contacted', at: at(4), by: 'Portal' });
	assert.equal((await build({ accounts: [account()], proof: { delivered: { 'other@example.com': at(4) } } })).contact.state, 'none');
});

test('outreach templates leave out account, access, staff and test mail', async () => {
	const { OUTREACH_TEMPLATES, EMAILS, STAFF_ALERTS } = await import('@tca/school');
	for (const key of [...EMAILS.filter((item) => item.stage === 'account').map((item) => item.key), 'account.code', 'access.granted', 'access.admin-invited', 'message.to-school', 'attendance.reported', 'announcement.preview', 'board.invite', 'staff.digest', 'test:tour.booked', '', ...Object.keys(STAFF_ALERTS)]) assert.ok(!OUTREACH_TEMPLATES.includes(key), key);
	for (const key of ['interest.autoreply', 'tour.proposed', 'interview.invite', 'application.approved', 'announcement']) assert.ok(OUTREACH_TEMPLATES.includes(key), key);
});

test('account-only: Mark contacted counts; a mailto click changes neither pipeline status nor next step', async () => {
	const { milestone, nextStep } = await import('../portal/src/lib/next-step.ts');
	const marked = await build({ accounts: [account()], proof: { families: { f1: [{ at: at(1), by: STAFF }] } } });
	assert.deepEqual(marked.contact, { state: 'contacted', at: at(1), by: STAFF });
	const before = await build({ accounts: [account()] });
	const clicked = await build({ accounts: [account()], inquiries: [inquiry({ externalSource: 'portal-account', externalId: 'f1', message: '', createdAt: at(40) })], proof: { emailed: { i1: [{ at: at(1), by: STAFF }] } } });
	assert.equal(clicked.contact.state, 'opened');
	assert.equal(milestone(clicked).label, 'Signed up');
	assert.equal(milestone(clicked).label, milestone(before).label);
	assert.equal(nextStep(clicked, null, now).key, nextStep(before, null, now).key);
	assert.equal(clicked.followUp, '', 'they never wrote in');
});

test('the Contacted note stamp is recognised, a note that only starts like it is not', async () => {
	const { CONTACTED_NOTE_PATTERN, contactedNote } = await import('@tca/school');
	const pattern = new RegExp(CONTACTED_NOTE_PATTERN);
	assert.match(contactedNote('Morgan Ellis'), pattern);
	assert.match(`${contactedNote('Morgan Ellis')} · Left a voicemail\nCall Friday`, pattern);
	assert.doesNotMatch('Contacted by phone? Not yet', pattern);
});

test('Contact filter: Not contacted is everyone still waiting', async () => {
	const { CONTACT_FILTERS, matchesContact } = await directory();
	const matches = Object.fromEntries(CONTACT_FILTERS.map(({ value }) => [value, ['none', 'opened', 'contacted'].filter((state) => matchesContact({ contact: { state } }, value))]));
	assert.deepEqual(matches, { 'not-contacted': ['none', 'opened'], opened: ['opened'], contacted: ['contacted'] });
});

test('in the database: a click only logs; Mark contacted always confirms', async (t) => {
	if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL is not set');
	const { db, dbReady, loadContactEvidence, listIncoming, listFamilyAccounts } = await import('@tca/school');
	const { markContacted, markProspectEmailed } = await import('../packages/school/src/incoming/repository.ts');
	const { buildDirectory, contactedActions, unconfirmedInquiries } = await directory();
	await dbReady();
	const sql = db(), env = { DEV_LOCAL: '1', DATABASE_URL: process.env.DATABASE_URL };
	const ask = randomUUID(), legacy = randomUUID(), visit = randomUUID(), family = randomUUID(), mailed = randomUUID();
	const address = (id) => `contact-${id}@example.com`;
	const read = async (id) => buildDirectory(await listFamilyAccounts(), await listIncoming(), [], Date.now(), [], await loadContactEvidence()).find((row) => row.account?.id === id || row.inquiries.some((item) => item.id === id));
	const savedDev = process.env.DEV_LOCAL;
	process.env.DEV_LOCAL = '1';
	try {
		for (const id of [ask, legacy, visit, mailed]) await sql`insert into inquiries (id, email, source) values (${id}, ${address(id)}, 'contact')`;
		await sql`update inquiries set status = 'confirmed' where id = ${visit}`;
		await sql`insert into families (id, name, email, password_hash, roles) values (${family}, 'Account Only', ${address(family)}, '', ${['prospect']})`;
		await sql`insert into family_emails (id, family_id, email, is_primary) values (${randomUUID()}, ${family}, ${address(family)}, true)`;

		assert.deepEqual(await markContacted(ask, STAFF, 'emailed', { env }), { ok: true });
		const [stored] = await sql`select status, contacted_at, contacted_by from inquiries where id = ${ask}`;
		assert.deepEqual({ ...stored }, { status: 'new', contacted_at: null, contacted_by: null });
		assert.deepEqual((await sql`select kind, note, by from inquiry_activity where inquiry_id = ${ask}`).map((row) => ({ ...row })), [{ kind: 'emailed', note: 'Opened email', by: STAFF }]);
		assert.equal((await read(ask)).contact.state, 'opened');
		assert.deepEqual(await markContacted(randomUUID(), STAFF, 'emailed', { env }), { error: 'Contact not found.' });

		// The page's Mark contacted, as the sheet posts it.
		const press = async (id) => {
			const row = await read(id), form = new FormData();
			if (row.account) form.set('family', row.account.id); else form.set('id', row.inquiries[0].id);
			for (const open of unconfirmedInquiries(row)) form.append('open', open);
			assert.deepEqual(await contactedActions({ locals: {} }, STAFF, () => '/done')['contacted-note'](form), { redirect: '/done' });
			return (await read(id)).contact;
		};
		await sql.begin(async (tx) => {
			await tx`update inquiries set status = 'contacted', contacted_at = now(), contacted_by = ${STAFF} where id = ${legacy}`;
			await tx`insert into inquiry_activity (id, inquiry_id, by, kind, note) values (${randomUUID()}, ${legacy}, ${STAFF}, 'emailed', 'Opened email')`;
		});
		assert.equal((await read(legacy)).contact.state, 'opened');
		for (const id of [ask, legacy, visit]) { const contact = await press(id); assert.deepEqual([contact.state, contact.by], ['contacted', STAFF]); }
		assert.equal((await sql`select status from inquiries where id = ${visit}`)[0].status, 'confirmed', 'a confirmed visit stays confirmed');

		// Account only: a click keeps it unconfirmed (twice makes one record), then the note alone confirms.
		assert.equal((await read(family)).contact.state, 'none');
		await markProspectEmailed(family, STAFF, { env }); await markProspectEmailed(family, STAFF, { env });
		const held = await sql`select id, status, contacted_at from inquiries where external_source = 'portal-account' and external_id = ${family}`;
		assert.deepEqual([held.length, held[0].status, held[0].contacted_at], [1, 'new', null]);
		assert.equal((await read(family)).contact.state, 'opened');
		await sql`delete from inquiries where id = ${held[0].id}`;
		assert.equal((await press(family)).state, 'contacted');

		// Portal email: sign-in codes and undelivered attempts don't count; delivered outreach does, in any letter case.
		const log = (template, delivered) => sql`insert into email_log (template, recipient, subject, delivered) values (${template}, ${address(mailed).toUpperCase()}, 'Fixture', ${delivered})`;
		await log('account.code', true); await log('tour.proposed', false);
		assert.equal((await read(mailed)).contact.state, 'none');
		await log('tour.proposed', true);
		assert.deepEqual([(await read(mailed)).contact.state, (await read(mailed)).contact.by], ['contacted', 'Portal']);
	} finally {
		if (savedDev === undefined) delete process.env.DEV_LOCAL; else process.env.DEV_LOCAL = savedDev;
		await sql`delete from inquiries where id in ${sql([ask, legacy, visit, mailed])} or external_id = ${family}`;
		await sql`delete from families where id = ${family}`;
		await sql`delete from email_log where lower(recipient) = ${address(mailed)}`;
	}
});

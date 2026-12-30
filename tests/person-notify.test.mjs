import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

// One notification address per person: backfill, helper, staff alerts, family routes, merges, picker.
// Never a real send: staff-alert tests mock fetch with a fake Resend key.
const skip = !process.env.DATABASE_URL;
const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const mail = (name) => `${name}-${stamp}@example.com`;

async function school() {
	const mod = await import('@tca/school');
	await mod.dbReady();
	return mod;
}

async function family(db, t, name, email, roles = ['guardian']) {
	const id = randomUUID();
	await db()`insert into families (id, name, email, phone, password_hash, roles) values (${id}, ${name}, ${email}, '', '', ${roles})`;
	t.after(async () => { await db()`delete from families where id = ${id}`; });
	return id;
}

async function address(db, familyId, email, { primary = false, verified = true, label = '', personId = null, roles = [], childId = null, verifiedAt = null } = {}) {
	const id = randomUUID();
	await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, label, person_id, roles, child_id)
		values (${id}, ${familyId}, ${email}, ${primary}, ${verified ? (verifiedAt ?? new Date()) : null}, ${label}, ${personId}, ${roles}, ${childId})`;
	return id;
}

async function person(db, familyId, name = '') {
	const id = randomUUID();
	await db()`insert into family_people (id, family_id, name) values (${id}, ${familyId}, ${name})`;
	return id;
}

const pointerOf = async (db, personId) => {
	const [row] = await db()`select e.email from family_people p left join family_emails e on e.id = p.notify_email_id where p.id = ${personId}`;
	return row?.email ?? null;
};
const personOf = async (db, email) => String((await db()`select person_id from family_emails where email = ${email}`)[0]?.person_id ?? '');

test('backfill: orphan addresses get people, pointers follow primary-verified then earliest-verified, students are left alone, and it runs once', { skip }, async (t) => {
	const { db, PERSON_NOTIFY_SQL } = await school();
	const fam = await family(db, t, 'Orphan Holder', mail('o-primary'));
	const kid = randomUUID();
	await db()`insert into children (id, family_id, kind, name, position) values (${kid}, ${fam}, 'student', 'Kid', 0)`;
	const earlier = new Date(Date.now() - 86_400_000);
	await address(db, fam, mail('o-primary'), { primary: true });
	await address(db, fam, mail('o-second'), { verifiedAt: earlier }); // unlabeled: the account holder's
	await address(db, fam, mail('o-guardian'), { label: 'Pat Orphan', verified: false }); // labeled: own person, nothing verified
	await address(db, fam, mail('o-student'), { childId: kid });
	// A second family: no primary, two unlabeled verified emails; the earliest verified wins.
	const fam2 = await family(db, t, 'No Primary', mail('n-late'));
	await address(db, fam2, mail('n-late'));
	await address(db, fam2, mail('n-early'), { verifiedAt: earlier });

	await db()`delete from settings where key = 'person_notify_email_v1'`;
	await db().unsafe(PERSON_NOTIFY_SQL).simple();

	const holder = await personOf(db, mail('o-primary'));
	assert.ok(holder, 'primary email got a person');
	assert.equal(await personOf(db, mail('o-second')), holder, 'unlabeled extra email goes to the account holder');
	const pat = await personOf(db, mail('o-guardian'));
	assert.ok(pat && pat !== holder, 'labeled email becomes its own person');
	assert.equal((await db()`select name from family_people where id = ${pat}`)[0].name, 'Pat Orphan');
	assert.equal(await personOf(db, mail('o-student')), '', 'student login never becomes a person');
	assert.equal(await pointerOf(db, holder), mail('o-primary'), 'primary verified wins over an earlier verified one');
	assert.equal(await pointerOf(db, pat), mail('o-guardian'), 'no verified email: primary, else earliest added');
	const noPrimary = await personOf(db, mail('n-late'));
	assert.equal(await personOf(db, mail('n-early')), noPrimary, 'a family with no primary still gets one holder');
	assert.equal(await pointerOf(db, noPrimary), mail('n-early'), 'earliest verified when there is no primary');
	assert.equal((await db()`select count(*)::int as n from family_people where family_id = ${fam}`)[0].n, 2);

	// One-time: a later choice survives, and a new orphan is not touched by a rerun.
	await db()`update family_people set notify_email_id = (select id from family_emails where email = ${mail('o-second')}) where id = ${holder}`;
	await address(db, fam, mail('o-later'));
	await db().unsafe(PERSON_NOTIFY_SQL).simple();
	assert.equal(await pointerOf(db, holder), mail('o-second'), 'rerun keeps the later choice');
	assert.equal(await personOf(db, mail('o-later')), '', 'rerun does not run the backfill again');
	assert.equal((await db()`select count(*)::int as n from settings where key = 'person_notify_email_v1'`)[0].n, 1);
});

test('notifyAddresses: swaps in each person\'s choice, dedupes case-insensitively, and falls back safely', { skip }, async (t) => {
	const { db, notifyAddresses, notifyTargets } = await school();
	const fam = await family(db, t, 'Helper', mail('h-gmail'));
	const jo = await person(db, fam, 'Jo');
	const gmail = await address(db, fam, mail('h-gmail'), { primary: true, personId: jo });
	const schoolId = await address(db, fam, mail('h-school'), { personId: jo });
	const unverified = await address(db, fam, mail('h-new'), { personId: jo, verified: false });
	const other = await person(db, fam, 'Other');
	const otherEmail = await address(db, fam, mail('h-other'), { personId: other });
	const lonely = await person(db, fam, 'Lonely');
	await address(db, fam, mail('h-lonely-a'), { personId: lonely, verified: false });
	await address(db, fam, mail('h-lonely-b'), { personId: lonely, verified: false });

	await db()`update family_people set notify_email_id = ${schoolId} where id = ${jo}`;
	assert.deepEqual(await notifyAddresses([mail('h-gmail'), mail('h-school').toUpperCase(), ` ${mail('h-gmail')} `]), [mail('h-school')], 'one copy, at the chosen address');
	const [target] = await notifyTargets([mail('h-gmail')]);
	assert.equal(target.personId, jo);
	assert.deepEqual(target.addresses.sort(), [mail('h-gmail'), mail('h-school'), mail('h-new')].sort(), 'all of the person\'s addresses, for except checks');

	// Pointer null: the person's default (primary verified), still one copy.
	await db()`update family_people set notify_email_id = null where id = ${jo}`;
	assert.deepEqual(await notifyAddresses([mail('h-school'), mail('h-gmail')]), [mail('h-gmail')]);
	// Pointer at someone else's address: ignored, default used.
	await db()`update family_people set notify_email_id = ${otherEmail} where id = ${jo}`;
	assert.deepEqual(await notifyAddresses([mail('h-school')]), [mail('h-gmail')]);
	// Pointer at an unverified address of their own: ignored, default used.
	await db()`update family_people set notify_email_id = ${unverified} where id = ${jo}`;
	assert.deepEqual(await notifyAddresses([mail('h-school')]), [mail('h-gmail')]);
	// Person with nothing verified, and unknown addresses: the address itself.
	assert.deepEqual(await notifyAddresses([mail('h-lonely-b'), 'Nobody@Example.com', 'nobody@example.com']), [mail('h-lonely-b'), 'nobody@example.com']);
	// Comma lists are accepted; two people stay two.
	assert.deepEqual(await notifyAddresses([`${mail('h-school')}, ${mail('h-other')}`]), [mail('h-gmail'), mail('h-other')]);
	assert.deepEqual(await notifyAddresses([]), []);
	void gmail;
});

const resendTo = (calls) => calls.filter((call) => call.url === 'https://api.resend.com/emails').flatMap((call) => JSON.parse(call.options.body).to);

function live(t, values) {
	for (const [key, value] of Object.entries(values)) {
		const old = process.env[key];
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
		t.after(() => old === undefined ? delete process.env[key] : process.env[key] = old);
	}
}

test('notifyStaff: one alert per admin person at their chosen address; except drops the whole person', { skip }, async (t) => {
	const office = mail('office');
	live(t, { RESEND_API_KEY: 'fake-test-key', DEV_LOCAL: undefined, SCHOOL_NOTIFY_WEBHOOK_URL: undefined, STAFF_NOTIFY_EMAIL: office, RESEND_MIN_INTERVAL_MS: '0', RESEND_RETRY_BASE_MS: '0' });
	const { db, notifyStaff } = await school();
	t.mock.method(console, 'error', () => {});
	t.after(async () => { await db()`delete from email_log where recipient like ${`%-${stamp}@example.com`}`; });
	const fam = await family(db, t, 'Admin Person', mail('a-gmail'));
	const ann = await person(db, fam, 'Ann');
	await address(db, fam, mail('a-gmail'), { primary: true, personId: ann, roles: ['admin'] });
	const annSchool = await address(db, fam, mail('a-school'), { personId: ann, roles: ['admin', 'super_admin'] });
	await db()`update family_people set notify_email_id = ${annSchool} where id = ${ann}`;
	const fam2 = await family(db, t, 'Second Admin', mail('b-only'));
	const bo = await person(db, fam2, 'Bo');
	await address(db, fam2, mail('b-only'), { primary: true, personId: bo, roles: ['admin'] });

	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify({ id: `re_${calls.length}` })); });
	await notifyStaff(`Alert ${stamp}`, 'Body', { kind: 'staff.inquiry' });
	const sent = resendTo(calls).filter((to) => to.endsWith(`-${stamp}@example.com`));
	assert.deepEqual(sent.sort(), [office, mail('a-school'), mail('b-only')].sort(), 'one per person, at the chosen address');

	calls.length = 0;
	await notifyStaff(`Alert again ${stamp}`, 'Body', { kind: 'staff.inquiry', except: [mail('a-gmail').toUpperCase()] });
	const again = resendTo(calls).filter((to) => to.endsWith(`-${stamp}@example.com`));
	assert.deepEqual(again.sort(), [office, mail('b-only')].sort(), 'except on any of Ann\'s addresses drops Ann');
});

test('routeEmail: one address per guardian by default; explicit routes win unchanged', { skip }, async (t) => {
	const { db, routeEmail, saveNotifications, notificationChoices } = await school();
	const fam = await family(db, t, 'Route Family', mail('r-mom'));
	const mom = await person(db, fam, 'Mom');
	await address(db, fam, mail('r-mom'), { primary: true, personId: mom });
	const momWork = await address(db, fam, mail('r-mom-work'), { personId: mom });
	await db()`update family_people set notify_email_id = ${momWork} where id = ${mom}`;
	const dad = await person(db, fam, 'Dad');
	await address(db, fam, mail('r-dad'), { personId: dad });
	await address(db, fam, mail('r-dad-new'), { personId: dad, verified: false });

	const route = (await routeEmail(fam, 'announcements', 'fallback@example.com')).split(', ').sort();
	assert.deepEqual(route, [mail('r-mom-work'), mail('r-dad')].sort());
	const choices = await notificationChoices(fam);
	assert.deepEqual([...choices.announcements.defaults].sort(), route, 'the account page shows the same defaults');

	assert.deepEqual(await saveNotifications(fam, 'tours', [mail('r-mom'), mail('r-mom-work')]), { ok: true });
	assert.deepEqual((await routeEmail(fam, 'tours', 'fallback@example.com')).split(', ').sort(), [mail('r-mom'), mail('r-mom-work')].sort(), 'explicit picks are used exactly as saved');
});

test('mergePeople keeps a valid choice, adopts the merged person\'s, or resets; mergeFamilies keeps choices valid', { skip }, async (t) => {
	const { db, mergePeople, mergeFamilies } = await school();
	// A: keep person has a valid choice; it stays.
	const homeA = await family(db, t, 'Jane A', mail('ja-home'));
	const workA = await family(db, t, 'Jane A', mail('ja-work'));
	const keepA = await person(db, homeA, 'Jane A');
	await address(db, homeA, mail('ja-home'), { primary: true, personId: keepA });
	const keepA2 = await address(db, homeA, mail('ja-home2'), { personId: keepA });
	await db()`update family_people set notify_email_id = ${keepA2} where id = ${keepA}`;
	const dropA = await person(db, workA, 'Jane A');
	const dropAEmail = await address(db, workA, mail('ja-work'), { primary: true, personId: dropA });
	await db()`update family_people set notify_email_id = ${dropAEmail} where id = ${dropA}`;
	assert.equal((await mergePeople({ keepEmail: mail('ja-home'), dropEmail: mail('ja-work'), by: 'test' })).ok, true);
	assert.equal(await pointerOf(db, keepA), mail('ja-home2'));

	// B: keep person has no choice; the merged-away person's choice (now theirs) is adopted.
	const homeB = await family(db, t, 'Jane B', mail('jb-home'));
	const workB = await family(db, t, 'Jane B', mail('jb-work'));
	const keepB = await person(db, homeB, 'Jane B');
	await address(db, homeB, mail('jb-home'), { primary: true, personId: keepB });
	const dropB = await person(db, workB, 'Jane B');
	await address(db, workB, mail('jb-work'), { primary: true, personId: dropB });
	const dropBChoice = await address(db, workB, mail('jb-work2'), { personId: dropB });
	await db()`update family_people set notify_email_id = ${dropBChoice} where id = ${dropB}`;
	assert.equal((await mergePeople({ keepEmail: mail('jb-home'), dropEmail: mail('jb-work'), by: 'test' })).ok, true);
	assert.equal(await pointerOf(db, keepB), mail('jb-work2'));

	// C: keep person's pointer is invalid (someone else's email); reset to their default.
	const homeC = await family(db, t, 'Jane C', mail('jc-home'));
	const workC = await family(db, t, 'Jane C', mail('jc-work'));
	const keepC = await person(db, homeC, 'Jane C');
	await address(db, homeC, mail('jc-home'), { primary: true, personId: keepC });
	const stranger = await person(db, homeC, 'Stranger');
	const strangerEmail = await address(db, homeC, mail('jc-stranger'), { personId: stranger });
	await db()`update family_people set notify_email_id = ${strangerEmail} where id = ${keepC}`;
	const dropC = await person(db, workC, 'Jane C');
	await address(db, workC, mail('jc-work'), { primary: true, personId: dropC });
	assert.equal((await mergePeople({ keepEmail: mail('jc-home'), dropEmail: mail('jc-work'), by: 'test' })).ok, true);
	assert.equal(await pointerOf(db, keepC), mail('jc-home'));

	// mergeFamilies: people move with their emails; choices stay; a removed choice is refilled.
	const famD = await family(db, t, 'Dee', mail('d-to'));
	const famE = await family(db, t, 'Eve', mail('e-from'));
	const dee = await person(db, famD, 'Dee');
	await address(db, famD, mail('d-to'), { primary: true, personId: dee });
	const eve = await person(db, famE, 'Eve');
	await address(db, famE, mail('e-from'), { primary: true, personId: eve });
	const eve2 = await address(db, famE, mail('e-from2'), { personId: eve });
	await db()`update family_people set notify_email_id = ${eve2} where id = ${eve}`;
	assert.equal((await mergeFamilies({ fromFamilyId: famE, toFamilyId: famD, by: 'test', staff: true })).ok, true);
	assert.equal(await pointerOf(db, eve), mail('e-from2'), 'moved person keeps their choice');
	assert.equal(await pointerOf(db, dee), null, 'a person with no choice stays on the default');
	assert.deepEqual(await (await school()).notifyAddresses([mail('d-to')]), [mail('d-to')]);
	// on delete set null: removing the chosen email leaves the person on their default.
	await db()`delete from family_emails where id = ${eve2}`;
	assert.equal(await pointerOf(db, eve), null);
	const { notifyAddresses } = await school();
	assert.deepEqual(await notifyAddresses([mail('e-from')]), [mail('e-from')]);
});

test('picker: setNotifyEmail accepts only the person\'s own verified email', { skip }, async (t) => {
	const { db, setNotifyEmail, notifyChoice, notifyChoiceFor } = await school();
	const fam = await family(db, t, 'Picker', mail('p-me'));
	const me = await person(db, fam, 'Me');
	await address(db, fam, mail('p-me'), { primary: true, personId: me });
	const mine = await address(db, fam, mail('p-me2'), { personId: me });
	const pending = await address(db, fam, mail('p-me-new'), { personId: me, verified: false });
	const spouse = await person(db, fam, 'Spouse');
	const theirs = await address(db, fam, mail('p-spouse'), { personId: spouse });
	const famOther = await family(db, t, 'Elsewhere', mail('p-else'));
	const elsewhere = await person(db, famOther, 'Else');
	const otherFamily = await address(db, famOther, mail('p-else'), { primary: true, personId: elsewhere });

	const refuse = async (input) => assert.equal((await setNotifyEmail(input)).ok, false, JSON.stringify(input));
	await refuse({ personId: me, emailId: theirs, familyId: fam });
	await refuse({ personId: me, emailId: otherFamily, familyId: fam });
	await refuse({ personId: me, emailId: otherFamily });
	await refuse({ personId: me, emailId: pending, familyId: fam });
	await refuse({ personId: elsewhere, emailId: otherFamily, familyId: fam });
	await refuse({ personId: me, emailId: 'not-a-uuid', familyId: fam });
	assert.equal(await pointerOf(db, me), null, 'nothing changed');

	assert.deepEqual(await setNotifyEmail({ personId: me, emailId: mine, familyId: fam }), { ok: true, email: mail('p-me2') });
	assert.equal(await pointerOf(db, me), mail('p-me2'));
	const choice = await notifyChoice(me);
	assert.equal(choice.current, mail('p-me2'));
	assert.deepEqual(choice.options.map((item) => item.email), [mail('p-me'), mail('p-me2'), mail('p-me-new')]);
	assert.equal((await notifyChoiceFor(mail('p-me'))).personId, me);
	assert.equal(await notifyChoiceFor('nobody@example.com'), null);
});

test('picker pages: the account action uses the signed-in person; the admin action checks super admin', () => {
	const account = readFileSync(new URL('../portal/src/lib/pages/account.ts', import.meta.url), 'utf8');
	const handler = account.slice(account.indexOf("'notify-to'"), account.indexOf("notify: async"));
	assert.match(handler, /personId: me\.id/);
	assert.match(handler, /familyId: family\.id/);
	assert.doesNotMatch(handler, /form\.get\('person/);
	const people = readFileSync(new URL('../portal/src/pages/admin/people.astro', import.meta.url), 'utf8');
	const admin = people.slice(people.indexOf("'notify-to'"), people.indexOf('add: async'));
	assert.match(admin, /roles\.includes\('super_admin'\)/);
	assert.match(admin, /setNotifyEmail\(\{ personId: choice\.personId/);
	assert.match(people, /Notifications go to/);
	assert.match(readFileSync(new URL('../portal/src/components/pages/account/AccountSettings.astro', import.meta.url), 'utf8'), /Notifications go to/);
});

// Run against the portal dev server after seed.mjs (ADMISSIONS_STORE=file): the composer's real
// multipart POST, then the family letter and the flyer routes, through the real middleware.
// Portal-only delivery and a draft: no email is sent.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { db, dbReady } from '@tca/school';
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
await dbReady();
const made = [];
after(async () => { for (const id of made) await db()`delete from announcements where id = ${id}`; await db().end(); });

function client(role) {
	const jar = new Map(role ? [['tca_family_session', seed.cookies[role]]] : []);
	return async (path, body) => {
		const response = await fetch(base + path, { method: body ? 'POST' : 'GET', redirect: 'manual', headers: { origin: base, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, ...(body ? { body } : {}) });
		for (const cookie of response.headers.getSetCookie()) { const pair = cookie.split(';')[0]; jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)); }
		const isText = /text|json/.test(response.headers.get('content-type') || '') || !response.headers.get('content-type');
		const buffer = new Uint8Array(await response.arrayBuffer());
		const html = isText ? new TextDecoder().decode(buffer) : '';
		return { status: response.status, location: response.headers.get('location'), headers: response.headers, html, buffer, csrf: html.match(/name="csrf" value="([^"]+)"/)?.[1] };
	};
}
const png = () => { const bytes = new Uint8Array(256); bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return bytes; };
const letter = (csrf, extra) => {
	const form = new FormData();
	for (const [key, value] of Object.entries({ csrf, title: 'Flyer e2e night', body: '<p>Join us.</p>', audience: 'all', delivery: 'portal', signOff: 'Warmly,', signedBy: 'Trinity Classical Academy', flyerAlt: 'Friday at 6 PM in the hall', ...extra })) form.append(key, value);
	return form;
};

test('staff attach a flyer to a draft; families see it only once the letter is published', async () => {
	const office = client('office'), ada = client('ada'), out = client('');
	const composer = await office('/admin/announcements/new');
	assert.equal(composer.status, 200);
	assert.match(composer.html, /enctype="multipart\/form-data"/);
	assert.match(composer.html, /PDF, PNG or JPG · up to 4 MB/);

	// Too big: the server says so and stores nothing.
	const big = letter(composer.csrf, { publish: 'no' });
	big.append('flyer', new File([new Uint8Array(4 * 1024 * 1024 + 1).fill(0x41)], 'big.png', { type: 'image/png' }));
	const refused = await office('/admin/announcements/new', big);
	assert.equal(refused.status, 200);
	assert.match(refused.html, /Flyer must be a PDF, PNG or JPG under 4 MB\./);

	// A file that isn't what it says (an .exe named .png).
	const fake = letter(composer.csrf, { publish: 'no' });
	fake.append('flyer', new File([new Uint8Array([0x4d, 0x5a, 0x90, 0, 0, 0, 0, 0, 0, 0])], 'flyer.png', { type: 'image/png' }));
	assert.match((await office('/admin/announcements/new', fake)).html, /Flyer must be a PDF, PNG or JPG under 4 MB\./);

	// No CSRF token: nothing saved.
	const noCsrf = letter('', { publish: 'no' });
	noCsrf.append('flyer', new File([png()], 'flyer.png', { type: 'image/png' }));
	assert.match((await office('/admin/announcements/new', noCsrf)).html, /That request expired/);

	const form = letter(composer.csrf, { publish: 'no' });
	form.append('flyer', new File([png()], 'Night flyer.png', { type: 'application/octet-stream' }));
	const saved = await office('/admin/announcements/new', form);
	assert.equal(saved.status, 302, saved.html.slice(0, 400));
	const id = saved.location.match(/\/admin\/announcements\/([0-9a-f-]{36})\?saved=1/)?.[1];
	assert.ok(id, saved.location);
	made.push(id);

	const draft = await office(`/admin/announcements/${id}`);
	assert.match(draft.html, /data-state="file"/);
	assert.match(draft.html, /Night flyer\.png/);
	assert.match(draft.html, new RegExp(`src="/admin/announcements/${id}/flyer"`), 'the letter preview shows the flyer');
	const preview = await office(`/admin/announcements/${id}/flyer`);
	assert.equal(preview.status, 200);
	assert.equal(preview.headers.get('content-type'), 'image/png');

	// Draft: not for families; signed out: sign-in.
	assert.equal((await ada(`/g/announcements/flyer/${id}`)).status, 404);
	const signedOut = await out(`/g/announcements/flyer/${id}`);
	assert.equal(signedOut.status, 302);
	assert.equal(new URL(signedOut.location, base).pathname, '/');
	assert.equal((await ada(`/admin/announcements/${id}/flyer`)).location, '/no-access', 'families cannot use the staff preview');

	const publish = letter(draft.csrf, { publish: 'yes' });
	const sent = await office(`/admin/announcements/${id}`, publish);
	assert.equal(sent.status, 302, sent.html.slice(0, 400));
	assert.match(sent.location, /published=0/, 'portal only: no email');

	const page = await ada(`/g/announcements?id=${id}`);
	assert.equal(page.status, 200);
	assert.match(page.html, /class="lf"/);
	assert.match(page.html, /alt="Friday at 6 PM in the hall"/);
	assert.match(page.html, /<dialog class="lf-lb"/);
	const file = await ada(`/g/announcements/flyer/${id}`);
	assert.equal(file.status, 200);
	assert.equal(file.headers.get('content-type'), 'image/png');
	assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
	assert.equal(file.headers.get('content-disposition'), 'inline; filename="Night flyer.png"');
	assert.match(file.headers.get('cache-control'), /private/);
	assert.deepEqual(file.buffer, png());
	// Seen before: 304, nothing sent again.
	const again = await fetch(`${base}/g/announcements/flyer/${id}`, { redirect: 'manual', headers: { cookie: `tca_family_session=${seed.cookies.ada}`, 'if-none-match': file.headers.get('etag') } });
	assert.equal(again.status, 304);

	// Sent: the composer shows it read-only, and a stale upload is refused.
	const readOnly = await office(`/admin/announcements/${id}`);
	assert.doesNotMatch(readOnly.html, /data-fly-pick/);
	const stale = letter(readOnly.csrf, { publish: 'no' });
	stale.append('flyer', new File([png()], 'other.png', { type: 'image/png' }));
	assert.match((await office(`/admin/announcements/${id}`, stale)).html, /already sent, so its flyer can’t change/);
});

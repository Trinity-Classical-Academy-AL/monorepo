import { CAMPUS } from './campus.ts';
import { flyerFromRow } from './announcement-flyers.ts';
import { sendTemplate } from './email-catalog.ts';
import { richTextToPlain, sanitizeRichText } from './rich-text.ts';
import type { Result } from './result.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { db, dbReady } from './db.ts';
import { likePattern } from './csv.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import { notifyStaff, portalOrigin, sendEmail } from './email.ts';
import { createInquiry } from './inquiries.ts';
import { mirrorPrimary, routeEmail, signInGoogleAccount, touchSignIn } from './accounts.ts';
import { safeNext } from './safe-next.ts';
import { writeAccountRsvp } from './guest-rsvps.ts';
import { reserveEmail } from './email-limits.ts';
import { STARTED_ACCOUNT } from './account-origin.ts';

export type TourDateRow = {
	date: string;
	startTime: string;
	endTime: string;
	capacity: number;
	enabled: boolean;
};

export type TourRequestRow = {
	id: string;
	createdAt: string;
	status: 'new' | 'contacted' | 'cancelled';
	tourDate: string;
	parentName: string;
	email: string;
	phone: string;
	children: number;
	grades: string[];
	hearAbout: string;
	message: string;
};

export type InterestRow = {
	id: string;
	createdAt: string;
	status: 'new' | 'contacted';
	name: string;
	email: string;
	phone: string;
	pagePath: string;
	message: string;
};

export type PortalRole = 'prospect' | 'guardian' | 'admin' | 'staff' | 'finance' | 'developer';

export type FamilyRow = {
	id: string;
	name: string;
	firstName: string;
	lastName: string;
	email: string;
	phone: string;
	roles: PortalRole[];
	emailVerifiedAt: string | null;
	createdAt: string;
	lastSignInAt: string | null;
	passwordChangedAt: string | null;
};

export type BookingRow = {
	id: string;
	familyId: string;
	familyName: string;
	email: string;
	tourDate: string;
	headCount: number;
	status: 'booked' | 'cancelled';
	createdAt: string;
};

export type QuestionRow = {
	id: string;
	familyId: string;
	familyName: string;
	email: string;
	body: string;
	status: 'new' | 'replied';
	createdAt: string;
};

export type EventRow = {
	id: string;
	title: string;
	description: string;
	startsAt: string;
	endsAt?: string;
	location: string;
	createdAt: string;
	showOnWebsite?: boolean;
	featurePopup?: boolean;
	collectRsvp?: boolean;
	rsvpUrl?: string;
	flyerName?: string;
	/** True when the event has a photo; served at /event-image/<id>. */
	hasImage?: boolean;
	type?: string;
	audience?: string[];
	allDay?: boolean;
};

export type RsvpRow = {
	id: string;
	eventId: string;
	eventTitle: string;
	familyId: string;
	familyName: string;
	email: string;
	headCount: number;
	createdAt: string;
};

type BannerDocument = { current: Record<string, unknown>; history: Record<string, unknown>[] };

function iso(value: unknown): string {
	if (!value) return '';
	if (value instanceof Date) return value.toISOString();
	return String(value);
}

function asStatus<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
	return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

async function logActivity(kind: string, summary: string) {
	await db()`insert into activity (kind, summary) values (${kind}, ${summary.slice(0, 500)})`;
}

export async function readSetting<T>(key: string): Promise<T | null> {
	await dbReady();
	const rows = await db()`select value from settings where key = ${key}`;
	return (rows[0]?.value as T | undefined) ?? null;
}

export async function writeSetting(key: string, value: unknown): Promise<void> {
	await dbReady();
	await db()`
		insert into settings (key, value) values (${key}, ${db().json(value as never)})
		on conflict (key) do update set value = excluded.value
	`;
}

export async function getBannerDocument(): Promise<BannerDocument | null> {
	const stored = await readSetting<BannerDocument>('banner');
	if (!stored?.current) return null;
	return { current: stored.current, history: Array.isArray(stored.history) ? stored.history : [] };
}

export async function saveBanner(next: Record<string, unknown>): Promise<BannerDocument> {
	const existing = await getBannerDocument();
	const current = existing?.current;
	const history = existing?.history ?? [];
	const keep = current && (current.text || current.flyer) ? [current, ...history].slice(0, 20) : history;
	const document: BannerDocument = {
		current: { ...next, updatedAt: new Date().toISOString() },
		history: keep,
	};
	await writeSetting('banner', document);
	await logActivity('banner', `Banner ${document.current.enabled ? 'saved (on)' : 'saved (off)'}: ${String(document.current.text || '').slice(0, 80)}`);
	return document;
}

export async function tourDatesConfigured(): Promise<boolean> {
	const flag = await readSetting<boolean>('tour_dates_configured');
	return flag === true;
}

export async function listTourDates(): Promise<TourDateRow[]> {
	await dbReady();
	const rows = await db()`
		select date::text as date, start_time, end_time, capacity, enabled
		from tour_dates
		order by date
	`;
	return rows.map((row) => ({
		date: String(row.date),
		startTime: String(row.start_time),
		endTime: String(row.end_time),
		capacity: Number(row.capacity),
		enabled: Boolean(row.enabled),
	}));
}

export async function saveTourDates(dates: TourDateRow[]): Promise<void> {
	await dbReady();
	await db().begin(async (tx) => {
		await tx`delete from tour_dates`;
		if (dates.length) {
			const rows = dates.map((date) => ({
				date: date.date, start_time: date.startTime, end_time: date.endTime,
				capacity: date.capacity, enabled: date.enabled,
			}));
			await tx`insert into tour_dates ${tx(rows)}`;
		}
		await tx`
			insert into settings (key, value) values ('tour_dates_configured', 'true'::jsonb)
			on conflict (key) do update set value = 'true'::jsonb
		`;
	});
	await logActivity('tour_dates', `Saved ${dates.length} tour date${dates.length === 1 ? '' : 's'}`);
}

export async function seatsFor(dates: string[]): Promise<Map<string, number>> {
	await dbReady();
	const map = new Map<string, number>();
	if (dates.length === 0) return map;
	const rows = await db()`
		select d::text as date,
			coalesce((select count(*) from tour_requests r where r.tour_date = d::date and r.status <> 'cancelled'), 0)
			+ coalesce((select sum(head_count) from tour_bookings b where b.tour_date = d::date and b.status = 'booked'), 0) as booked
		from unnest(${dates}::text[]) as d
	`;
	for (const row of rows) map.set(String(row.date), Number(row.booked));
	return map;
}

async function withDateLock<T>(date: string, task: (tx: ReturnType<typeof db>, seats: number) => Promise<T>): Promise<T> {
	await dbReady();
	const result = await db().begin(async (tx) => {
		await tx`select pg_advisory_xact_lock(hashtext(${date}))`;
		const rows = await tx`
			select
				coalesce((select count(*) from tour_requests r where r.tour_date = ${date}::date and r.status <> 'cancelled'), 0)
				+ coalesce((select sum(head_count) from tour_bookings b where b.tour_date = ${date}::date and b.status = 'booked'), 0) as booked
		`;
		return task(tx as unknown as ReturnType<typeof db>, Number(rows[0]?.booked ?? 0));
	});
	return result as T;
}

export async function createWebsiteTourRequest(input: {
	tourDate: string;
	capacity: number;
	parentName: string;
	email: string;
	phone: string;
	children: number;
	grades: string[];
	hearAbout: string;
	message: string;
}): Promise<{ ok: true; request: TourRequestRow } | { ok: false; code: 'date_full' }> {
	const id = randomUUID();
	const created = await withDateLock(input.tourDate, async (tx, seats) => {
		if (seats >= input.capacity) return null;
		await tx`
			insert into tour_requests (id, status, tour_date, parent_name, email, phone, children, grades, hear_about, message)
			values (${id}, 'new', ${input.tourDate}, ${input.parentName}, ${input.email}, ${input.phone}, ${input.children}, ${input.grades}, ${input.hearAbout}, ${input.message})
		`;
		return true;
	});
	if (!created) return { ok: false, code: 'date_full' };
	const request = (await listTourRequests('')).find((row) => row.id === id)!;
	await logActivity('tour_request', `${input.parentName} requested a tour on ${input.tourDate}`);
	await notifyStaff(
		'New tour request',
		[`Name: ${input.parentName}`, `Email: ${input.email}`, `Phone: ${input.phone}`, `Tour: ${input.tourDate}`, `Grades: ${input.grades.join(', ') || '—'}`, `Message: ${input.message || '—'}`].join('\n'),
		{ kind: 'staff.tour-request' },
	);
	return { ok: true, request };
}

function mapRequest(row: Record<string, unknown>): TourRequestRow {
	return {
		id: String(row.id),
		createdAt: iso(row.created_at as Date),
		status: asStatus(String(row.status), ['new', 'contacted', 'cancelled'] as const, 'new'),
		tourDate: String(row.tour_date),
		parentName: String(row.parent_name),
		email: String(row.email),
		phone: String(row.phone),
		children: Number(row.children),
		grades: Array.isArray(row.grades) ? row.grades.map(String) : [],
		hearAbout: String(row.hear_about ?? ''),
		message: String(row.message ?? ''),
	};
}

export async function listTourRequests(query: string): Promise<TourRequestRow[]> {
	await dbReady();
	const rows = query
		? await db()`
			select id, created_at, status, tour_date::text as tour_date, parent_name, email, phone, children, grades, hear_about, message
			from tour_requests
			where parent_name ilike ${likePattern(query)} escape '\\'
				or email ilike ${likePattern(query)} escape '\\'
				or phone ilike ${likePattern(query)} escape '\\'
				or message ilike ${likePattern(query)} escape '\\'
				or tour_date::text ilike ${likePattern(query)} escape '\\'
			order by created_at desc
		`
		: await db()`
			select id, created_at, status, tour_date::text as tour_date, parent_name, email, phone, children, grades, hear_about, message
			from tour_requests
			order by created_at desc
		`;
	return rows.map((row) => mapRequest(row));
}

export async function setTourRequestStatus(id: string, status: 'new' | 'contacted' | 'cancelled'): Promise<boolean> {
	await dbReady();
	const rows = await db()`update tour_requests set status = ${status} where id = ${id} returning parent_name, tour_date::text as tour_date`;
	if (!rows[0]) return false;
	await logActivity('tour_request', `${rows[0].parent_name}'s tour on ${rows[0].tour_date} marked ${status}`);
	return true;
}

export async function listInterest(query: string): Promise<InterestRow[]> {
	await dbReady();
	const rows = query
		? await db()`
			select id, created_at, status, name, email, phone, page_path, message
			from interest_notes
			where name ilike ${likePattern(query)} escape '\\'
				or email ilike ${likePattern(query)} escape '\\'
				or phone ilike ${likePattern(query)} escape '\\'
				or message ilike ${likePattern(query)} escape '\\'
			order by created_at desc
		`
		: await db()`select id, created_at, status, name, email, phone, page_path, message from interest_notes order by created_at desc`;
	return rows.map((row) => ({
		id: String(row.id),
		createdAt: iso(row.created_at),
		status: asStatus(String(row.status), ['new', 'contacted'] as const, 'new'),
		name: String(row.name),
		email: String(row.email),
		phone: String(row.phone ?? ''),
		pagePath: String(row.page_path ?? ''),
		message: String(row.message ?? ''),
	}));
}

export async function createInterest(input: { name: string; email: string; phone: string; pagePath: string; message: string }): Promise<InterestRow> {
	await dbReady();
	const id = randomUUID();
	await db()`
		insert into interest_notes (id, name, email, phone, page_path, message)
		values (${id}, ${input.name}, ${input.email}, ${input.phone}, ${input.pagePath}, ${input.message})
	`;
	await logActivity('interest', `${input.name} left an interest note`);
	await notifyStaff('New interest note', [`Name: ${input.name}`, `Email: ${input.email}`, `Phone: ${input.phone || '—'}`, `Page: ${input.pagePath}`, `Message: ${input.message || '—'}`].join('\n'), { kind: 'staff.interest-note' });
	const rows = await listInterest('');
	return rows.find((row) => row.id === id)!;
}

export async function setInterestStatus(id: string, status: 'new' | 'contacted'): Promise<boolean> {
	await dbReady();
	const rows = await db()`update interest_notes set status = ${status} where id = ${id} returning name`;
	if (!rows[0]) return false;
	await logActivity('interest', `${rows[0].name}'s interest note marked ${status}`);
	return true;
}

function tokenHash(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

export async function issueToken(familyId: string, purpose: 'verify' | 'reset', hours: number, email = '', next = ''): Promise<string> {
	const token = randomBytes(32).toString('base64url');
	const id = randomUUID();
	await db()`
		insert into email_tokens (id, family_id, purpose, token_hash, expires_at, email, return_path)
		values (${id}, ${familyId}, ${purpose}, ${tokenHash(token)}, now() + make_interval(hours => ${hours}), ${email}, ${safeNext(next) || ''})
	`;
	return token;
}

export async function signUpFamily(input: { name: string; email: string; phone: string; password: string }): Promise<
	| { ok: true; familyId: string; verifyUrl: string; email: Awaited<ReturnType<typeof sendEmail>> }
	| { ok: false; code: 'email_taken' }
> {
	await dbReady();
	const email = input.email.trim().toLowerCase();
	const existing = await db()`select id from families where email = ${email} union select family_id from family_emails where email = ${email}`;
	if (existing[0]) return { ok: false, code: 'email_taken' };
	const id = randomUUID();
	const passwordHash = await hashPassword(input.password);
	await db()`
		insert into families (id, name, email, phone, password_hash)
		values (${id}, ${input.name.trim()}, ${email}, ${input.phone}, ${passwordHash})
	`;
	const token = await issueToken(id, 'verify', 48);
	const verifyUrl = `${portalOrigin()}/verify?token=${encodeURIComponent(token)}`;
	const emailResult = await sendTemplate('account.verify', email, { name: input.name.trim(), link: verifyUrl });
	await mirrorPrimary(id);
	await logActivity('family', `${input.name.trim()} created a family account`);
	return { ok: true, familyId: id, verifyUrl, email: emailResult };
}

export async function verifyEmailToken(token: string): Promise<string | null> {
	await dbReady();
	const rows = await db()`
		update email_tokens
		set used_at = now()
		where token_hash = ${tokenHash(token)}
			and purpose = 'verify'
			and used_at is null
			and expires_at > now()
		returning family_id
	`;
	const familyId = rows[0]?.family_id ? String(rows[0].family_id) : '';
	if (!familyId) return null;
	await db()`update families set email_verified_at = coalesce(email_verified_at, now()) where id = ${familyId}`;
	await db()`
		update family_emails set verified_at = coalesce(verified_at, now())
		where family_id = ${familyId} and is_primary
	`;
	return familyId;
}

export async function signInFamily(email: string, password: string): Promise<
	| { ok: true; familyId: string; email: string }
	| { ok: false; code: 'invalid' | 'unverified'; verifyUrl?: string; email?: Awaited<ReturnType<typeof sendEmail>> }
> {
	await dbReady();
	const address = email.trim().toLowerCase();
	const linked = await db()`
		select family_id, password_hash, verified_at from family_emails where email = ${address}
	`;
	if (linked[0]) {
		if (!linked[0].password_hash || !(await verifyPassword(password, String(linked[0].password_hash)))) return { ok: false, code: 'invalid' };
		if (!linked[0].verified_at) return { ok: false, code: 'invalid' };
		await touchSignIn(String(linked[0].family_id));
		return { ok: true, familyId: String(linked[0].family_id), email: address };
	}
	const rows = await db()`select id, password_hash, email_verified_at, name, email from families where email = ${address}`;
	const family = rows[0];
	if (!family || !(await verifyPassword(password, String(family.password_hash)))) return { ok: false, code: 'invalid' };
	if (!family.email_verified_at) {
		const token = await issueToken(String(family.id), 'verify', 48, address);
		const verifyUrl = `${portalOrigin()}/verify?token=${encodeURIComponent(token)}`;
		const emailResult = await sendTemplate('account.verify', String(family.email), { name: String(family.name || ''), link: verifyUrl });
		return { ok: false, code: 'unverified', verifyUrl, email: emailResult };
	}
	await mirrorPrimary(String(family.id));
	await touchSignIn(String(family.id));
	return { ok: true, familyId: String(family.id), email: address };
}

/** Past the email limits (email-limits.ts), given the caller's `ip`, it answers as it does for an unknown address. */
export async function requestPasswordReset(email: string, { ip = '' }: { ip?: string } = {}): Promise<{ verifyUrl: string | null; email: Awaited<ReturnType<typeof sendEmail>> | null }> {
	await dbReady();
	const address = email.trim().toLowerCase();
	const linked = await db()`
		select e.family_id, e.email, f.name from family_emails e
		join families f on f.id = e.family_id
		where e.email = ${address} and e.verified_at is not null and e.child_id is null
	`;
	// A student's sign-in is managed by their parents, so it never gets a reset link.
	const [student] = await db()`select 1 from family_emails where email = ${address} and child_id is not null`;
	if (student) return { verifyUrl: null, email: null };
	const rows = linked[0]
		? linked
		: await db()`select id as family_id, name, email from families where email = ${address}`;
	if (!rows[0]) return { verifyUrl: null, email: null };
	const place = await reserveEmail('reset', address, ip);
	if (!place) return { verifyUrl: null, email: null };
	const token = await issueToken(String(rows[0].family_id), 'reset', 1, address);
	const resetUrl = `${portalOrigin()}/reset?token=${encodeURIComponent(token)}`;
	let emailResult: Awaited<ReturnType<typeof sendEmail>> | null = null;
	try {
		emailResult = await sendTemplate('account.reset', address, { name: String(rows[0].name || ''), link: resetUrl });
	} finally {
		await place.settle(emailResult);
	}
	return { verifyUrl: resetUrl, email: emailResult };
}

export async function resetPassword(token: string, password: string): Promise<boolean> {
	await dbReady();
	const rows = await db()`
		update email_tokens
		set used_at = now()
		where token_hash = ${tokenHash(token)}
			and purpose = 'reset'
			and used_at is null
			and expires_at > now()
		returning family_id, email
	`;
	if (!rows[0]) return false;
	const passwordHash = await hashPassword(password);
	const familyId = String(rows[0].family_id);
	const address = String(rows[0].email || '');
	if (address) {
		// Following the emailed link proves the address, which is how invited guardians verify.
		await db()`update family_emails set password_hash = ${passwordHash}, verified_at = coalesce(verified_at, now()) where family_id = ${familyId} and email = ${address}`;
		await db()`update families set password_changed_at = now() where id = ${familyId}`;
		await db()`update families set password_hash = ${passwordHash} where id = ${familyId} and lower(email) = ${address}`;
		return true;
	} else {
		await db()`update family_emails set password_hash = ${passwordHash} where family_id = ${familyId} and password_hash is not null and child_id is null`;
	}
	await db()`update families set password_hash = ${passwordHash}, password_changed_at = now() where id = ${familyId}`;
	return true;
}

export async function getFamily(id: string): Promise<FamilyRow | null> {
	await dbReady();
	const rows = await db()`
		select f.id, f.name, f.first_name, f.last_name, f.email, f.phone, f.roles,
			f.email_verified_at, f.created_at, f.last_sign_in_at, f.password_changed_at,
			exists (select 1 from family_emails e where e.family_id = f.id) as has_emails
		from families f
		-- A merged family resolves to the family it joined.
		where f.id = (select coalesce(m.merged_into_id, m.id) from families m where m.id = ${id})
	`;
	// Preserve legacy account repair, but avoid two extra reads for migrated families.
	if (rows[0] && !rows[0].has_emails) await mirrorPrimary(String(rows[0].id));
	if (!rows[0]) return null;
	return mapFamily(rows[0]);
}

function mapFamily(row: Record<string, unknown>): FamilyRow {
	const roles = Array.isArray(row.roles) ? row.roles.map(String).filter((role): role is PortalRole => role === 'prospect' || role === 'guardian' || role === 'admin') : [];
	return {
		id: String(row.id),
		name: String(row.name),
		firstName: String(row.first_name ?? ''),
		lastName: String(row.last_name ?? ''),
		email: String(row.email),
		phone: String(row.phone ?? ''),
		roles: roles.length ? roles : ['prospect'],
		emailVerifiedAt: row.email_verified_at ? iso(row.email_verified_at) : null,
		createdAt: iso(row.created_at),
		lastSignInAt: row.last_sign_in_at ? iso(row.last_sign_in_at) : null,
		passwordChangedAt: row.password_changed_at ? iso(row.password_changed_at) : null,
	};
}

export function adminEmails(): string[] {
	return (process.env.PORTAL_ADMIN_EMAILS || '')
		.split(',')
		.map((email) => email.trim().toLowerCase())
		.filter(Boolean);
}

export async function tooManyAttempts(kind: string, key: string, limit = 8): Promise<boolean> {
	await dbReady();
	const rows = await db()`
		select count(*)::int as n from auth_attempts
		where kind = ${kind} and key = ${key} and created_at > now() - interval '15 minutes'
	`;
	return Number(rows[0]?.n ?? 0) >= limit;
}

export async function recordAttempt(kind: string, key: string): Promise<void> {
	await dbReady();
	await db()`insert into auth_attempts (kind, key) values (${kind}, ${key})`;
}

/**
 * Email a setup link to someone with no password yet, starting their account if needed. Past the
 * email limits (email-limits.ts), given the caller's `ip`, nothing is created or sent and the answer
 * is still 'sent' (with no link), so the page says the same thing either way.
 */
export async function beginPortalEmail(emailInput: string, next = '', { ip = '' }: { ip?: string } = {}): Promise<
	| { step: 'password'; googleOnly?: boolean }
	| { step: 'pending' }
	| { step: 'sent'; verifyUrl: string; delivered: boolean }
> {
	await dbReady();
	const email = emailInput.trim().toLowerCase();
	const linked = await db()`
		select family_id, password_hash, verified_at, is_primary from family_emails where email = ${email}
	`;
	if (linked[0]?.password_hash) return { step: 'password' };
	if (linked[0]?.verified_at) return { step: 'password', googleOnly: true };
	if (linked[0] && !linked[0].is_primary) return { step: 'pending' };
	const existing = linked[0]
		? [{ id: linked[0].family_id, password_hash: '' }]
		: await db()`select id, password_hash from families where email = ${email}`;
	if (!linked[0] && existing[0]?.password_hash) return { step: 'password' };
	const place = await reserveEmail('signin', email, ip);
	if (!place) return { step: 'sent', verifyUrl: '', delivered: false };
	let familyId = existing[0] ? String(existing[0].id) : '';
	if (!familyId) {
		familyId = randomUUID();
		const roles = adminEmails().includes(email) ? ['prospect', 'admin'] : ['prospect'];
		await db()`
			insert into families (id, name, email, phone, password_hash, roles)
			values (${familyId}, ${''}, ${email}, ${''}, ${''}, ${roles})
		`;
		await logActivity('family', `${email}${STARTED_ACCOUNT}`);
	}
	await mirrorPrimary(familyId);
	const token = await issueToken(familyId, 'verify', 24, email, next);
	const verifyUrl = `${portalOrigin()}/verify?token=${encodeURIComponent(token)}`;
	let result: Awaited<ReturnType<typeof sendEmail>> | null = null;
	try {
		result = await sendTemplate('account.setup', email, { link: verifyUrl });
	} finally {
		await place.settle(result);
	}
	return { step: 'sent', verifyUrl, delivered: result.delivered };
}

export async function finishPortalSetup(input: { token: string; firstName: string; lastName: string; password: string }): Promise<FamilyRow | null> {
	await dbReady();
	const familyId = await verifyEmailToken(input.token);
	if (!familyId) return null;
	const name = `${input.firstName.trim()} ${input.lastName.trim()}`.trim();
	const passwordHash = await hashPassword(input.password);
	const current = await getFamily(familyId);
	const email = current?.email ?? '';
	const roles = Array.from(new Set([...(current?.roles ?? []), 'prospect', ...(adminEmails().includes(email) ? (['admin'] as const) : [])]));
	await db()`
		update families
		set name = ${name}, first_name = ${input.firstName.trim()}, last_name = ${input.lastName.trim()},
			password_hash = ${passwordHash}, email_verified_at = coalesce(email_verified_at, now()),
			roles = ${roles}
		where id = ${familyId}
	`;
	await db()`
		update family_emails
		set password_hash = ${passwordHash}, verified_at = coalesce(verified_at, now())
		where family_id = ${familyId} and (email = ${email} or is_primary)
	`;
	await touchSignIn(familyId);
	return getFamily(familyId);
}

export async function portalTokenLive(token: string): Promise<{ email: string; next: string | null } | null> {
	await dbReady();
	const rows = await db()`
		select f.email, t.return_path from email_tokens t
		join families f on f.id = t.family_id
		where t.token_hash = ${tokenHash(token)} and t.purpose = 'verify' and t.used_at is null and t.expires_at > now()
	`;
	return rows[0] ? { email: String(rows[0].email), next: safeNext(String(rows[0].return_path)) } : null;
}

export async function subscribeUpdates(emailInput: string, source: string): Promise<void> {
	await dbReady();
	const email = emailInput.trim().toLowerCase();
	const inserted = await db()`
		insert into updates_list (email, source) values (${email}, ${source})
		on conflict (email) do nothing
		returning email
	`;
	if (inserted[0]) {
		await createInquiry({ email, name: '', phone: '', grades: [], message: 'Asked for email updates only.', source, notify: false });
		await logActivity('updates', `${email} asked for updates`);
	}
}

export async function createTimeRequest(input: { familyId: string; note: string; headCount: number }): Promise<void> {
	await dbReady();
	await db()`
		insert into time_requests (id, family_id, note, head_count)
		values (${randomUUID()}, ${input.familyId}, ${input.note}, ${input.headCount})
	`;
	await logActivity('tour', `A family asked for a different tour time`);
}

export async function listTimeRequests(): Promise<Array<{ id: string; familyName: string; email: string; note: string; headCount: number; status: string; createdAt: string }>> {
	await dbReady();
	const rows = await db()`
		select t.id, f.name as family_name, f.email, t.note, t.head_count, t.status, t.created_at
		from time_requests t join families f on f.id = t.family_id
		order by t.created_at desc
	`;
	return rows.map((row) => ({
		id: String(row.id),
		familyName: String(row.family_name),
		email: String(row.email),
		note: String(row.note),
		headCount: Number(row.head_count),
		status: String(row.status),
		createdAt: iso(row.created_at),
	}));
}

export async function setTimeRequestStatus(id: string, status: 'new' | 'confirmed' | 'declined'): Promise<void> {
	await dbReady();
	await db()`update time_requests set status = ${status} where id = ${id}`;
}

export async function listStudents(familyId: string) {
	await dbReady();
	const rows = await db()`select id, name, grade, teacher from children where kind = 'student' and family_id = ${familyId} order by name`;
	return rows.map((row) => ({ id: String(row.id), name: String(row.name), grade: String(row.grade), teacher: String(row.teacher) }));
}

/** Published family announcements, newest first; with a reader (sign-in email), which ones they haven't opened. */
export async function listAnnouncements(reader = '') {
	await dbReady();
	const who = reader.trim().toLowerCase();
	const rows = await db()`select a.id, a.title, a.body, a.created_at, a.sign_off, a.signed_by, a.flyer_key, a.flyer_name, a.flyer_type, a.flyer_size, a.flyer_alt, a.flyer_thumb_key,
			(${who} <> '' and a.created_at > coalesce((select (value #>> '{}')::timestamptz from settings where key = 'announcement_reads_since'), now())
				and not exists (select 1 from announcement_reads r where r.announcement_id = a.id and r.reader = ${who})) as unread
		from announcements a where a.status = 'sent' and a.in_portal and a.audience not in ('prospective') order by a.created_at desc`;
	// (announcementFlyerFile serves flyers by this same rule; keep the two in step.)
	// body: safe rich text (older plain-text bodies become paragraphs); text: for previews.
	return rows.map((row) => ({ id: String(row.id), title: String(row.title), body: sanitizeRichText(String(row.body)), text: richTextToPlain(String(row.body)), createdAt: iso(row.created_at), signOff: String(row.sign_off || 'Warmly,'), signedBy: String(row.signed_by || 'Trinity Classical Academy'), unread: Boolean(row.unread), flyer: flyerFromRow(row) }));
}

/** This person opened the announcement. */
export async function markAnnouncementRead(id: string, reader: string): Promise<void> {
	await dbReady();
	if (!reader.trim()) return;
	await db()`insert into announcement_reads (announcement_id, reader) select id, ${reader.trim().toLowerCase()} from announcements where id::text = ${id} on conflict do nothing`;
}

/** Announcements this person hasn't opened yet (for the sidebar badge). */
export async function unreadAnnouncements(reader: string): Promise<number> {
	return (await listAnnouncements(reader)).filter((item) => item.unread).length;
}

export async function grantRoles(familyId: string, roles: PortalRole[]): Promise<void> {
	await dbReady();
	await db()`update families set roles = ${roles} where id = ${familyId}`;
}

export async function signInWithGoogle(profile: { sub: string; email: string; givenName: string; familyName: string }): Promise<FamilyRow & { sessionEmail: string }> {
	const signed = await signInGoogleAccount(profile);
	const family = await getFamily(signed.id);
	if (!family) throw new Error('Could not open the Google account.');
	return Object.assign(family, { sessionEmail: signed.sessionEmail });
}

export async function inviteStaff(emailInput: string): Promise<'granted' | 'invited'> {
	await dbReady();
	const email = emailInput.trim().toLowerCase();
	const linked = await db()`select family_id from family_emails where email = ${email}`;
	const existing = linked[0] ? [{ id: linked[0].family_id }] : await db()`select id from families where email = ${email}`;
	if (existing[0]) {
		const current = await getFamily(String(existing[0].id));
		const roles = Array.from(new Set([...(current?.roles ?? []), 'admin'])) as PortalRole[];
		await grantRoles(String(existing[0].id), roles);
		await sendEmail({
			to: email,
			subject: 'Admin access on TCA Portal',
			text: `Admin access was added to your TCA Portal account. Sign in to open Admin.\n\n${portalOrigin()}`,
			template: 'access.admin-granted',
		});
		return 'granted';
	}
	const id = randomUUID();
	await db()`
		insert into families (id, name, email, phone, password_hash, roles)
		values (${id}, ${''}, ${email}, ${''}, ${''}, ${['prospect', 'admin']})
	`;
	await mirrorPrimary(id);
	await sendEmail({
		to: email,
		subject: 'You’re invited to TCA Portal',
		text: `You’re invited to TCA Portal. Sign in with this email to finish creating your account.\n\n${portalOrigin()}`,
		template: 'access.admin-invited',
	});
	return 'invited';
}

export async function updateFamilyProfile(id: string, input: { name: string; phone: string; password?: string; currentPassword?: string }): Promise<Result> {
	const family = await db()`select password_hash from families where id = ${id}`;
	if (!family[0]) return { ok: false, error: 'That account is not on file.' };
	if (input.password) {
		if (!input.currentPassword || !(await verifyPassword(input.currentPassword, String(family[0].password_hash)))) {
			return { ok: false, error: 'The current password does not match.' };
		}
		const passwordHash = await hashPassword(input.password);
		await db()`update families set name = ${input.name.trim()}, phone = ${input.phone}, password_hash = ${passwordHash} where id = ${id}`;
	} else {
		await db()`update families set name = ${input.name.trim()}, phone = ${input.phone} where id = ${id}`;
	}
	return { ok: true };
}

export async function listFamilies(query: string): Promise<FamilyRow[]> {
	await dbReady();
	const rows = query
		? await db()`
			select id, name, first_name, last_name, email, phone, roles, email_verified_at, created_at, last_sign_in_at, password_changed_at from families
			where merged_into_id is null and (name ilike ${likePattern(query)} escape '\\'
				or email ilike ${likePattern(query)} escape '\\'
				or phone ilike ${likePattern(query)} escape '\\')
			order by created_at desc
		`
		: await db()`select id, name, first_name, last_name, email, phone, roles, email_verified_at, created_at, last_sign_in_at, password_changed_at from families where merged_into_id is null order by created_at desc`;
	return rows.map(mapFamily);
}

export async function activeBooking(familyId: string): Promise<BookingRow | null> {
	const rows = await listBookings('');
	return rows.find((row) => row.familyId === familyId && row.status === 'booked') ?? null;
}

export async function bookTour(input: { familyId: string; familyName: string; email: string; tourDate: string; capacity: number; headCount: number }): Promise<
	{ ok: true } | { ok: false; code: 'already_booked' | 'date_full' | 'bad_count' }
> {
	if (!Number.isInteger(input.headCount) || input.headCount < 1 || input.headCount > 12) return { ok: false, code: 'bad_count' };
	const existing = await db()`select id from tour_bookings where family_id = ${input.familyId} and status = 'booked'`;
	if (existing[0]) return { ok: false, code: 'already_booked' };
	const id = randomUUID();
	const booked = await withDateLock(input.tourDate, async (tx, seats) => {
		if (seats + input.headCount > input.capacity) return false;
		await tx`
			insert into tour_bookings (id, family_id, tour_date, head_count, status)
			values (${id}, ${input.familyId}, ${input.tourDate}, ${input.headCount}, 'booked')
		`;
		return true;
	});
	if (!booked) return { ok: false, code: 'date_full' };
	await logActivity('booking', `${input.familyName} booked ${input.headCount} for ${input.tourDate}`);
	await sendEmail({
		to: input.email,
		subject: 'Your Trinity tour is booked',
		text: `Hello ${input.familyName},\n\nYou are booked for the campus tour on ${input.tourDate}, 9:00–10:00 AM, for ${input.headCount}.\n${CAMPUS}\n\nTo change plans, cancel the booking in the family portal and choose another date.`,
		template: 'tour.booked-legacy',
	});
	await notifyStaff('New tour booking', `${input.familyName} (${input.email}) booked ${input.headCount} for ${input.tourDate}.`, { kind: 'staff.tour-booking-legacy' });
	return { ok: true };
}

export async function cancelBooking(id: string, familyId?: string): Promise<boolean> {
	await dbReady();
	const rows = familyId
		? await db()`
			update tour_bookings set status = 'cancelled'
			where id = ${id} and family_id = ${familyId} and status = 'booked'
			returning family_id, tour_date::text as tour_date
		`
		: await db()`
			update tour_bookings set status = 'cancelled'
			where id = ${id} and status = 'booked'
			returning family_id, tour_date::text as tour_date
		`;
	if (!rows[0]) return false;
	await logActivity('booking', `Tour booking on ${rows[0].tour_date} was cancelled`);
	return true;
}

export async function listBookings(query: string): Promise<BookingRow[]> {
	await dbReady();
	const rows = query
		? await db()`
			select b.id, b.family_id, f.name as family_name, f.email, b.tour_date::text as tour_date, b.head_count, b.status, b.created_at
			from tour_bookings b join families f on f.id = b.family_id
			where f.name ilike ${likePattern(query)} escape '\\'
				or f.email ilike ${likePattern(query)} escape '\\'
				or b.tour_date::text ilike ${likePattern(query)} escape '\\'
			order by b.created_at desc
		`
		: await db()`
			select b.id, b.family_id, f.name as family_name, f.email, b.tour_date::text as tour_date, b.head_count, b.status, b.created_at
			from tour_bookings b join families f on f.id = b.family_id
			order by b.created_at desc
		`;
	return rows.map((row) => ({
		id: String(row.id),
		familyId: String(row.family_id),
		familyName: String(row.family_name),
		email: String(row.email),
		tourDate: String(row.tour_date),
		headCount: Number(row.head_count),
		status: asStatus(String(row.status), ['booked', 'cancelled'] as const, 'booked'),
		createdAt: iso(row.created_at),
	}));
}

export async function askQuestion(familyId: string, familyName: string, email: string, body: string): Promise<void> {
	await dbReady();
	await db()`insert into questions (id, family_id, body) values (${randomUUID()}, ${familyId}, ${body})`;
	await logActivity('question', `${familyName} asked a question`);
	await notifyStaff('New family question', `${familyName} (${email}) asked:\n\n${body}`, { kind: 'staff.family-question' });
}

export async function listQuestions(query: string, familyId?: string): Promise<QuestionRow[]> {
	await dbReady();
	const rows = await db()`
		select q.id, q.family_id, f.name as family_name, f.email, q.body, q.status, q.created_at
		from questions q join families f on f.id = q.family_id
		where (${familyId ?? null}::uuid is null or q.family_id = ${familyId ?? null})
			and (
				${query} = ''
				or f.name ilike ${likePattern(query || ' ')} escape '\\'
				or f.email ilike ${likePattern(query || ' ')} escape '\\'
				or q.body ilike ${likePattern(query || ' ')} escape '\\'
			)
		order by q.created_at desc
	`;
	return rows.map((row) => ({
		id: String(row.id),
		familyId: String(row.family_id),
		familyName: String(row.family_name),
		email: String(row.email),
		body: String(row.body),
		status: asStatus(String(row.status), ['new', 'replied'] as const, 'new'),
		createdAt: iso(row.created_at),
	}));
}

export async function markQuestionReplied(id: string): Promise<boolean> {
	await dbReady();
	const rows = await db()`update questions set status = 'replied' where id = ${id} returning id`;
	if (!rows[0]) return false;
	await logActivity('question', 'A question was marked replied');
	return true;
}

export async function listEvents(): Promise<EventRow[]> {
	await dbReady();
	const rows = await db()`select id, title, description, starts_at, ends_at, location, created_at, show_on_website, feature_popup, collect_rsvp, rsvp_url, flyer_name, image_key, type, audience, all_day from events order by starts_at`;
	return rows.map((row) => ({
		id: String(row.id),
		title: String(row.title),
		description: String(row.description ?? ''),
		startsAt: iso(row.starts_at),
		endsAt: row.ends_at ? iso(row.ends_at) : '',
		location: String(row.location ?? ''),
		createdAt: iso(row.created_at),
		showOnWebsite: Boolean(row.show_on_website),
		featurePopup: Boolean(row.feature_popup),
		collectRsvp: Boolean(row.collect_rsvp),
		rsvpUrl: String(row.rsvp_url ?? ''),
		flyerName: String(row.flyer_name ?? ''),
		hasImage: Boolean(row.image_key),
		type: String(row.type || 'gathering'),
		audience: (row.audience ?? []) as string[],
		allDay: Boolean(row.all_day),
	}));
}

/** Upcoming events a viewer may see: by audience; staff-only never shows to families. */
export function canSee(event: Pick<EventRow, 'audience'>, viewer: 'prospective' | 'enrolled' | 'any'): boolean {
	const audience = event.audience ?? [];
	if (audience.includes('staff') && audience.length === 1) return false;
	if (viewer === 'any') return true;
	return audience.includes('public') || audience.includes(viewer);
}

/** The stored key for an event's photo, or '' when it has none. */
export async function eventImageKey(id: string): Promise<string> {
	await dbReady();
	if (!/^[0-9a-f-]{36}$/i.test(id)) return '';
	const [row] = await db()`select image_key from events where id = ${id}`;
	return String(row?.image_key ?? '');
}

export async function upcomingEvents(now = new Date(), viewer: 'prospective' | 'enrolled' | 'any' = 'any'): Promise<EventRow[]> {
	const events = await listEvents();
	return events.filter((event) => new Date(event.startsAt).getTime() >= now.getTime() - 60 * 60 * 1000 && canSee(event, viewer));
}

export async function saveEvent(input: { id?: string; title: string; description: string; startsAt: string; location: string; endsAt?: string; showOnWebsite?: boolean; featurePopup?: boolean; collectRsvp?: boolean; rsvpUrl?: string; flyerKey?: string; flyerName?: string }): Promise<string> {
	await dbReady();
	const id = input.id || randomUUID();
	const ends = input.endsAt || null;
	const show = input.showOnWebsite === undefined ? null : input.showOnWebsite;
	const popup = input.featurePopup === undefined ? null : input.featurePopup;
	const rsvp = input.collectRsvp === undefined ? null : input.collectRsvp;
	const rsvpUrl = input.rsvpUrl || '';
	const flyerKey = input.flyerKey || '';
	const flyerName = input.flyerName || '';
	if (popup) await db()`update events set feature_popup = false where id <> ${id}`;
	if (input.id) {
		await db()`
			update events set title = ${input.title}, description = ${input.description}, starts_at = ${input.startsAt}, ends_at = coalesce(${ends}::timestamptz, ends_at), location = ${input.location},
				show_on_website = coalesce(${show}::boolean, show_on_website), feature_popup = coalesce(${popup}::boolean, feature_popup), collect_rsvp = coalesce(${rsvp}::boolean, collect_rsvp), rsvp_url = case when ${input.rsvpUrl !== undefined} then ${rsvpUrl} else rsvp_url end,
				flyer_key = case when ${flyerKey} = '' then flyer_key else ${flyerKey} end,
				flyer_name = case when ${flyerName} = '' then flyer_name else ${flyerName} end
			where id = ${id}
		`;
		await logActivity('event', `Updated event “${input.title}”`);
	} else {
		await db()`
			insert into events (id, title, description, starts_at, ends_at, location, show_on_website, feature_popup, collect_rsvp, rsvp_url, flyer_key, flyer_name)
			values (${id}, ${input.title}, ${input.description}, ${input.startsAt}, ${ends}, ${input.location}, ${Boolean(show)}, ${Boolean(popup)}, ${Boolean(rsvp)}, ${rsvpUrl}, ${flyerKey}, ${flyerName})
		`;
		await logActivity('event', `Created event “${input.title}”`);
	}
	return id;
}

export async function deleteEvent(id: string): Promise<void> {
	await dbReady();
	// Only an event that hasn't ended is "cancelled"; deleting a past one tells nobody.
	const families = await db()`select f.id, f.email, e.title from rsvps r join families f on f.id = r.family_id join events e on e.id = r.event_id
		where r.event_id = ${id} and coalesce(e.ends_at, e.starts_at + interval '3 hours') > now()`;
	const guests = await db()`select g.email, e.title from event_guest_rsvps g join events e on e.id = g.event_id
		where g.event_id = ${id} and coalesce(e.ends_at, e.starts_at + interval '3 hours') > now()`;
	const rows = await db()`delete from events where id = ${id} returning title`;
	if (!rows[0]) return;
	const sent = new Set<string>();
	for (const family of families) {
		const to = await routeEmail(String(family.id), 'tours', String(family.email));
		if (sent.has(to.toLowerCase())) continue;
		sent.add(to.toLowerCase());
		await sendTemplate('event.cancelled', to, { event: String(family.title) });
	}
	for (const guest of guests) {
		const to = String(guest.email).trim();
		if (!to || sent.has(to.toLowerCase())) continue;
		sent.add(to.toLowerCase());
		await sendTemplate('event.cancelled', to, { event: String(guest.title) });
	}
	await logActivity('event', `Deleted event “${rows[0].title}”`);
}

export async function listRsvps(query: string): Promise<RsvpRow[]> {
	await dbReady();
	const rows = query
		? await db()`
			select r.id, r.event_id, e.title as event_title, r.family_id, f.name as family_name, f.email, r.head_count, r.created_at
			from rsvps r
			join events e on e.id = r.event_id
			join families f on f.id = r.family_id
			where f.name ilike ${likePattern(query)} escape '\\'
				or f.email ilike ${likePattern(query)} escape '\\'
				or e.title ilike ${likePattern(query)} escape '\\'
			order by r.created_at desc
		`
		: await db()`
			select r.id, r.event_id, e.title as event_title, r.family_id, f.name as family_name, f.email, r.head_count, r.created_at
			from rsvps r
			join events e on e.id = r.event_id
			join families f on f.id = r.family_id
			order by r.created_at desc
		`;
	return rows.map((row) => ({
		id: String(row.id),
		eventId: String(row.event_id),
		eventTitle: String(row.event_title),
		familyId: String(row.family_id),
		familyName: String(row.family_name),
		email: String(row.email),
		headCount: Number(row.head_count),
		createdAt: iso(row.created_at),
	}));
}

export async function setRsvp(input: { eventId: string; familyId: string; familyName: string; email: string; eventTitle: string; headCount: number }): Promise<Result> {
	// Omitting note preserves any note entered on the public RSVP page.
	const result = await writeAccountRsvp(input);
	if (!result.ok) return result;
	// Email on the change, not on the save: a new RSVP confirms; a new head count only tells staff.
	if (result.previous === null) {
		await logActivity('rsvp', `${input.familyName} RSVPed ${input.headCount} for ${input.eventTitle}`);
		await sendTemplate('event.rsvp', await routeEmail(input.familyId, 'tours', input.email), { name: input.familyName, people: input.headCount, event: input.eventTitle, link: `${portalOrigin()}/events` });
		await notifyStaff('New RSVP', `${input.familyName} (${input.email}) RSVPed ${input.headCount} for ${input.eventTitle}.`, { kind: 'staff.rsvp-new' });
	} else if (result.previous !== input.headCount) {
		await logActivity('rsvp', `${input.familyName} changed their RSVP for ${input.eventTitle} from ${result.previous} to ${input.headCount}`);
		await notifyStaff('RSVP changed', `${input.familyName} (${input.email}) changed their RSVP for ${input.eventTitle} from ${result.previous} to ${input.headCount}.`, { kind: 'staff.rsvp-changed' });
	}
	return { ok: true };
}

export async function cancelRsvp(eventId: string, familyId: string): Promise<void> {
	await dbReady();
	await db()`delete from rsvps where event_id = ${eventId} and family_id = ${familyId}`;
}

export async function dashboardCounts(): Promise<{
	newRequests: number;
	newInterest: number;
	families: number;
	openQuestions: number;
	bookings: number;
	rsvps: number;
}> {
	await dbReady();
	const rows = await db()`
		select
			(select count(*) from tour_requests where status = 'new') as new_requests,
			(select count(*) from interest_notes where status = 'new') as new_interest,
			(select count(*) from families) as families,
			(select count(*) from questions where status = 'new') as open_questions,
			(select count(*) from tour_bookings where status = 'booked') as bookings,
			(select count(*) from rsvps) as rsvps
	`;
	const row = rows[0];
	return {
		newRequests: Number(row?.new_requests ?? 0),
		newInterest: Number(row?.new_interest ?? 0),
		families: Number(row?.families ?? 0),
		openQuestions: Number(row?.open_questions ?? 0),
		bookings: Number(row?.bookings ?? 0),
		rsvps: Number(row?.rsvps ?? 0),
	};
}

export async function recentActivity(limit = 12): Promise<{ createdAt: string; kind: string; summary: string }[]> {
	await dbReady();
	const rows = await db()`select created_at, kind, summary from activity order by id desc limit ${limit}`;
	return rows.map((row) => ({ createdAt: iso(row.created_at), kind: String(row.kind), summary: String(row.summary) }));
}

export type LegacyBundle = {
	banner?: { current?: Record<string, unknown>; history?: Record<string, unknown>[] } | null;
	dates?: { date: string; startTime: string; endTime: string; capacity: number; enabled: boolean }[] | null;
	requests?: Record<string, unknown>[] | null;
	interest?: Record<string, unknown>[] | null;
};

/** One-time copy from the old Netlify Blobs (or local file) store into Postgres. */
export async function importLegacyBundle(bundle: LegacyBundle): Promise<'imported' | 'skipped'> {
	await dbReady();
	return db().begin(async (tx) => {
		await tx`select pg_advisory_xact_lock(440214)`;
		const flag = await tx`select value from settings where key = 'legacy_import'`;
		if (flag[0]) return 'skipped' as const;
		if (bundle.banner?.current) {
			await tx`
				insert into settings (key, value) values ('banner', ${tx.json(bundle.banner as never)})
				on conflict (key) do nothing
			`;
		}
		if (bundle.dates && bundle.dates.length) {
			for (const date of bundle.dates) {
				await tx`
					insert into tour_dates (date, start_time, end_time, capacity, enabled)
					values (${date.date}, ${date.startTime}, ${date.endTime}, ${date.capacity}, ${date.enabled !== false})
					on conflict (date) do nothing
				`;
			}
			await tx`
				insert into settings (key, value) values ('tour_dates_configured', 'true'::jsonb)
				on conflict (key) do nothing
			`;
		}
		for (const request of bundle.requests ?? []) {
			const status = request.status === 'cancelled' ? 'cancelled' : 'new';
			const id = String(request.id || randomUUID());
			await tx`
				insert into tour_requests (id, created_at, status, tour_date, parent_name, email, phone, children, grades, hear_about, message)
				values (
					${id},
					${String(request.createdAt || new Date().toISOString())},
					${status},
					${String(request.tourDateId || request.tourDate || '')},
					${String(request.parentName || '')},
					${String(request.email || '')},
					${String(request.phone || '')},
					${Number(request.children) || 0},
					${Array.isArray(request.grades) ? request.grades.map(String) : []},
					${String(request.hearAbout || '')},
					${String(request.message || '')}
				)
				on conflict (id) do nothing
			`;
		}
		for (const note of bundle.interest ?? []) {
			await tx`
				insert into interest_notes (id, created_at, status, name, email, phone, page_path, message)
				values (
					${String(note.id || randomUUID())},
					${String(note.createdAt || new Date().toISOString())},
					'new',
					${String(note.name || '')},
					${String(note.email || '')},
					${String(note.phone || '')},
					${String(note.pagePath || '')},
					${String(note.message || '')}
				)
				on conflict (id) do nothing
			`;
		}
		await tx`insert into settings (key, value) values ('legacy_import', '{"done":true}'::jsonb) on conflict (key) do nothing`;
		return 'imported' as const;
	});
}

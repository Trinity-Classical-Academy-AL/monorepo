import type { Result } from './result.ts';
import { sendTemplate } from './email-catalog.ts';
import { randomUUID } from 'node:crypto';
import { db, dbReady } from './db.ts';
import { recordAttempt, tooManyAttempts } from './data.ts';
import { logPortalEvent } from './log.ts';
import { portalOrigin, sendEmail } from './email.ts';
import { routeEmail } from './accounts.ts';
import { saveFlyerBytes, readFlyerBytes } from './flyers.ts';
import { csvResponse, toCsv } from './csv.ts';
import type postgres from 'postgres';
import { canSee, fileAudience, inReadingList, type AccessDoc, type FileAudience, type RecipientCount } from './document-access.ts';
import { notifyDocument } from './document-notify.ts';

/**
 * Older saves passed JSON.stringify(...) into a jsonb parameter. postgres.js encoded that string again,
 * so some rows hold a JSON string instead of an array/object. Read both shapes.
 */
export function jsonValue<T>(value: unknown, fallback: T): T {
	let current = value;
	for (let depth = 0; typeof current === 'string' && depth < 3; depth += 1) {
		try {
			current = JSON.parse(current);
		} catch {
			return fallback;
		}
	}
	if (current === null || current === undefined) return fallback;
	if (Array.isArray(fallback) !== Array.isArray(current) || typeof current !== 'object') return fallback;
	return current as T;
}

export type DocAudience = FileAudience;
/** A form question. `choice` questions list their options; `file` answers store an uploaded file ("key|name"). */
export type Question = { id: string; label: string; type: string; required: boolean; options?: string[] };
export const FORM_PURPOSES = [
	{ value: 'general', label: 'General (sent to families now)' },
	{ value: 'reenrollment', label: 'Re-enrollment' },
	{ value: 'application', label: 'Full application (sent when a family is approved)' },
	{ value: 'contract', label: 'Enrollment agreement (sent for each child enrolling)' },
	{ value: 'teacher', label: 'Teacher full application (sent when a candidate moves to Full application)' },
] as const;

const DOC_BYTES = 25 * 1024 * 1024;

function sniffDocument(bytes: Uint8Array): string | null {
	if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
	if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
	if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
	if (bytes.length >= 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return 'application/msword';
	return null;
}

type FamilyView = { id: string; roles: string[] };
type StudentView = { id: string; name: string; grade: string };

export async function familyStudents(familyId: string): Promise<StudentView[]> {
	await dbReady();
	const rows = await db()`select id, name, grade from children where kind = 'student' and family_id = ${familyId} order by name`;
	return rows.map((row) => ({ id: String(row.id), name: String(row.name), grade: String(row.grade) }));
}

/** The viewer for the shared document rule (document-access.ts): the household, its roles and its students' grades. */
const viewerOf = (family: FamilyView, students: StudentView[]) => ({ id: family.id, roles: family.roles, grades: students.map((student) => student.grade) });
const fileOf = (doc: { audience: string; grade: string; familyId: string }): AccessDoc => ({ kind: 'file', audience: doc.audience, grade: doc.grade, familyId: doc.familyId });

const guardianDocument = (row: Record<string, unknown>) => ({
	id: String(row.id),
	title: String(row.title),
	category: String(row.category),
	audience: String(row.audience),
	grade: String(row.grade),
	familyId: row.family_id ? String(row.family_id) : '',
	fileName: String(row.file_name),
	contentType: String(row.content_type),
	size: Number(row.file_size),
	updatedAt: row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : '',
});

/** Published files on this person's Documents page (families, staff and admins alike; see `inReadingList`). */
export async function listGuardianDocuments(family: FamilyView, query = '') {
	await dbReady();
	const students = await familyStudents(family.id);
	const viewer = viewerOf(family, students);
	const rows = await db()`
		select id, title, category, audience, grade, family_id, file_name, content_type, file_size, updated_at
		from school_documents where status = 'published' order by category, title
	`;
	const needle = query.trim().toLowerCase();
	return rows
		.map(guardianDocument)
		.filter((doc) => inReadingList(fileOf(doc), viewer))
		.filter((doc) => !needle || `${doc.title} ${doc.category}`.toLowerCase().includes(needle));
}

/**
 * One published file this person may open (`canSee`: admins may open any). `family` null is
 * someone signed out: only a published Public file.
 */
export async function readGuardianDocument(family: FamilyView | null, id: string) {
	await dbReady();
	if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
	const [row] = await db()`
		select id, title, category, audience, grade, family_id, file_name, content_type, file_size, updated_at
		from school_documents where id = ${id} and status = 'published'
	`;
	if (!row) return null;
	const doc = guardianDocument(row);
	return canSee(fileOf(doc), family ? viewerOf(family, await familyStudents(family.id)) : null) ? doc : null;
}

/** Is this a published Public file? (Signed-out downloads: nothing else gets through.) */
export async function publicFileExists(id: string): Promise<boolean> {
	await dbReady();
	if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
	const [row] = await db()`select 1 from school_documents where id = ${id} and status = 'published' and audience = 'public'`;
	return Boolean(row);
}

export async function readDocumentBytes(family: FamilyView | null, id: string) {
	const doc = await readGuardianDocument(family, id);
	if (!doc) {
		logPortalEvent('warn', 'document_denied', { familyId: family?.id ?? '', documentId: id });
		return null;
	}
	const rows = await db()`select file_key from school_documents where id = ${id}`;
	const file = await readFlyerBytes(String(rows[0]?.file_key || ''));
	if (!file) return null;
	return { ...file, title: doc.title };
}

export async function saveSchoolDocument(input: {
	id?: string;
	title: string;
	category: string;
	audience: DocAudience;
	grade: string;
	familyId: string;
	publish: boolean;
	file?: { bytes: Uint8Array; name: string; contentType: string };
	email: boolean;
}): Promise<Result<{ id: string; emailed: RecipientCount | null }>> {
	await dbReady();
	const title = input.title.trim().slice(0, 160);
	if (!title) return { ok: false, error: 'Add a title.' };
	input = { ...input, audience: fileAudience(input.audience) };
	// Only a grade or family choice keeps its grade or family.
	if (input.audience !== 'grade') input.grade = '';
	if (input.audience !== 'family') input.familyId = '';
	if (input.audience === 'grade' && !input.grade) return { ok: false, error: 'Choose a grade.' };
	if (input.audience === 'family' && !input.familyId) return { ok: false, error: 'Choose a family.' };
	let fileKey = '';
	let fileName = '';
	let contentType = '';
	let size = 0;
	if (input.file && input.file.bytes.byteLength) {
		if (input.file.bytes.byteLength > DOC_BYTES) return { ok: false, error: 'Files must be 25 MB or smaller.' };
		const sniffed = sniffDocument(input.file.bytes);
		if (!sniffed) return { ok: false, error: 'Use a PDF, Word, JPG, or PNG.' };
		const saved = await saveFlyerBytes(input.file.bytes, { name: input.file.name, contentType: sniffed }, 'doc');
		fileKey = saved.key;
		fileName = saved.name;
		contentType = saved.contentType;
		size = saved.size;
	}
	const id = input.id || randomUUID();
	const status = input.publish ? 'published' : 'draft';
	if (input.id) {
		await db()`
			update school_documents set title = ${title}, category = ${input.category}, audience = ${input.audience},
				grade = ${input.grade}, family_id = ${input.familyId || null}, status = ${status}, updated_at = now(),
				file_key = case when ${fileKey} = '' then file_key else ${fileKey} end,
				file_name = case when ${fileName} = '' then file_name else ${fileName} end,
				content_type = case when ${contentType} = '' then content_type else ${contentType} end,
				file_size = case when ${size} = 0 then file_size else ${size} end
			where id = ${id}
		`;
	} else {
		if (!fileKey) return { ok: false, error: 'Choose a file.' };
		await db()`
			insert into school_documents (id, title, category, audience, grade, family_id, status, file_key, file_name, content_type, file_size)
			values (${id}, ${title}, ${input.category}, ${input.audience}, ${input.grade}, ${input.familyId || null}, ${status}, ${fileKey}, ${fileName}, ${contentType}, ${size})
		`;
	}
	// Email only when the admin ticked the box and published, right now. Never on a draft.
	const emailed = input.publish && input.email
		? await notifyDocument({ kind: 'file', audience: input.audience, grade: input.grade, familyId: input.familyId, title, link: `${portalOrigin()}/documents?doc=${id}` })
		: null;
	return { ok: true, id, emailed };
}

export async function listAdminDocuments() {
	await dbReady();
	const rows = await db()`select id, title, category, audience, grade, family_id, status, file_name, content_type, updated_at from school_documents order by updated_at desc`;
	return rows.map((row) => ({
		id: String(row.id),
		title: String(row.title),
		category: String(row.category),
		audience: String(row.audience),
		grade: String(row.grade),
		familyId: row.family_id ? String(row.family_id) : '',
		status: String(row.status),
		fileName: String(row.file_name),
		contentType: String(row.content_type ?? ''),
		updatedAt: row.updated_at ? new Date(row.updated_at as string | Date).toISOString() : '',
	}));
}

export async function deleteSchoolDocument(id: string) {
	await dbReady();
	await db()`delete from school_documents where id = ${id}`;
}

export async function saveSchoolForm(input: {
	id?: string;
	title: string;
	instructions: string;
	audience: string;
	grade: string;
	dueOn: string;
	questions: Question[];
	publish: boolean;
	purpose?: string;
}): Promise<Result<{ id: string }>> {
	await dbReady();
	const title = input.title.trim().slice(0, 160);
	if (!title) return { ok: false, error: 'Add a title.' };
	const questions = input.questions.filter((question) => question.label.trim()).map((question) => ({ ...question, id: question.id || randomUUID(), label: question.label.trim().slice(0, 200), options: question.type === 'choice' ? (question.options ?? []).map((option) => option.trim()).filter(Boolean).slice(0, 20) : undefined }));
	if (questions.some((question) => question.type === 'choice' && !question.options?.length)) return { ok: false, error: 'Add the choices for each multiple-choice question (separate them with commas).' };
	if (input.publish && questions.length === 0) return { ok: false, error: 'Add a question.' };
	const id = input.id || randomUUID();
	const status = input.publish ? 'open' : 'draft';
	const due = /^\d{4}-\d{2}-\d{2}$/.test(input.dueOn) ? input.dueOn : null;
	const purpose = ['general', 'reenrollment', 'application', 'contract', 'teacher'].includes(input.purpose || '') ? input.purpose! : 'general';
	if (input.id) {
		await db()`update school_forms set title = ${title}, instructions = ${input.instructions}, audience = ${input.audience}, grade = ${input.grade}, due_on = ${due}, status = ${status}, purpose = ${purpose}, questions = ${db().json(questions as unknown as postgres.JSONValue)} where id = ${id}`;
	} else {
		await db()`insert into school_forms (id, title, instructions, audience, grade, due_on, status, purpose, questions) values (${id}, ${title}, ${input.instructions}, ${input.audience}, ${input.grade}, ${due}, ${status}, ${purpose}, ${db().json(questions as unknown as postgres.JSONValue)})`;
	}
	// Re-enrollment forms go out from the Re-enrollment page, linked to each enrollment.
	if (input.publish && purpose === 'general') await assignForm(id);
	if (input.publish && (purpose === 'application' || purpose === 'contract')) await (await import('./applications.ts')).catchUpForms(purpose);
	return { ok: true, id };
}

async function assignForm(formId: string) {
	await db()`
		insert into form_assignments (id, form_id, family_id, student_id)
		select gen_random_uuid(), form.id, s.family_id, s.id
		from school_forms form
		join (select id, family_id, name, grade, teacher from children where kind = 'student') s on (form.audience <> 'grade' or s.grade = form.grade)
		join families f on f.id = s.family_id
		where form.id = ${formId} and form.audience <> 'family' and f.merged_into_id is null
			and exists (select 1 from enrollments e where e.child_id = s.id and e.status = 'enrolled' and e.school_year = school_year_of((now() at time zone 'America/Chicago')::date))
		on conflict (form_id, family_id, student_id) do nothing
	`;
}

export async function listAdminForms() {
	await dbReady();
	const rows = await db()`
		select f.id, f.title, f.audience, f.grade, f.due_on::text as due_on, f.status, f.purpose,
			(select count(*) from form_assignments a where a.form_id = f.id and a.status = 'submitted')::int as submitted,
			(select count(*) from form_assignments a where a.form_id = f.id)::int as total
		from school_forms f order by f.created_at desc
	`;
	return rows.map((row) => ({
		id: String(row.id),
		title: String(row.title),
		audience: String(row.audience),
		grade: String(row.grade),
		dueOn: String(row.due_on || ''),
		purpose: String(row.purpose || 'general'),
		status: String(row.status),
		submitted: Number(row.submitted),
		total: Number(row.total),
	}));
}

export async function formTracker(formId: string) {
	await dbReady();
	const forms = await db()`select id, title, audience, grade, due_on::text as due_on, questions, instructions, purpose, status from school_forms where id = ${formId}`;
	const form = forms[0];
	if (!form) return null;
	const rows = await db()`
		select a.id, a.status, a.submitted_at, a.signature_name, a.answers, s.name as student, s.grade, f.name as family
		from form_assignments a
		left join (select id, family_id, name, grade, teacher from children where kind = 'student') s on s.id = a.student_id
		join families f on f.id = a.family_id
		where a.form_id = ${formId}
		order by s.name
	`;
	return {
		id: String(form.id),
		title: String(form.title),
		audience: String(form.audience),
		grade: String(form.grade),
		dueOn: String(form.due_on || ''),
		instructions: String(form.instructions || ''),
		purpose: String(form.purpose || 'general'),
		status: String(form.status || 'draft'),
		questions: jsonValue<Question[]>(form.questions, []),
		rows: rows.map((row) => ({
			id: String(row.id),
			status: String(row.status),
			student: String(row.student || 'Family'),
			grade: String(row.grade || ''),
			family: String(row.family || ''),
			signature: String(row.signature_name || ''),
			submittedAt: row.submitted_at ? new Date(row.submitted_at as string | Date).toISOString() : '',
			answers: jsonValue<Record<string, string>>(row.answers, {}),
		})),
	};
}

export async function remindForm(formId: string): Promise<number> {
	await dbReady();
	if (await tooManyAttempts('remind', formId, 3)) return -1;
	await recordAttempt('remind', formId);
	const form = await db()`select title, due_on::text as due_on from school_forms where id = ${formId}`;
	const missing = await db()`
		select a.id, a.family_id, f.email from form_assignments a
		join families f on f.id = a.family_id
		where a.form_id = ${formId} and a.status <> 'submitted'
	`;
	for (const row of missing) {
		await sendTemplate('form.reminder', await routeEmail(String(row.family_id), 'announcements', String(row.email)), { title: String(form[0]?.title || 'a school form'), due: form[0]?.due_on ? ` by ${form[0].due_on}` : '', link: `${portalOrigin()}/g/forms/${row.id}` });
		await db()`update form_assignments set reminded_at = now() where id = ${row.id}`;
	}
	return missing.length;
}

export function trackerCsv(tracker: NonNullable<Awaited<ReturnType<typeof formTracker>>>) {
	return csvResponse(`${tracker.title}.csv`, toCsv(tracker.rows, [
		{ key: 'student', label: 'Student' },
		{ key: 'family', label: 'Family' },
		{ key: 'grade', label: 'Grade' },
		{ key: 'status', label: 'Status' },
		{ key: 'submittedAt', label: 'Submitted' },
		{ key: 'signature', label: 'Signature' },
	]));
}

export async function guardianForms(familyId: string) {
	await dbReady();
	const rows = await db()`
		select a.id, a.status, a.answers, a.signature_name, a.submitted_at, a.application_id, a.enrollment_id, a.student_id, f.title, f.due_on::text as due_on, f.questions, f.instructions, f.purpose, s.name as student
		from form_assignments a
		join school_forms f on f.id = a.form_id
		left join children s on s.id = a.student_id
		where a.family_id = ${familyId} and f.status = 'open'
			-- A closed application or enrollment closes its open forms (submitted ones stay as a record).
			and (a.status = 'submitted' or (
				(a.application_id is null or exists (select 1 from applications app where app.id = a.application_id and app.status in ('interview', 'approved')))
				and (f.purpose <> 'contract' or exists (select 1 from enrollments e where e.id = a.enrollment_id and e.status = 'pending'))))
		order by f.due_on nulls last, f.title
	`;
	return rows.map((row) => ({
		id: String(row.id),
		status: String(row.status),
		title: String(row.title),
		dueOn: String(row.due_on || ''),
		student: String(row.student || 'Your family'),
		instructions: String(row.instructions || ''),
		questions: jsonValue<Question[]>(row.questions, []),
		answers: jsonValue<Record<string, string>>(row.answers, {}),
		signature: String(row.signature_name || ''),
		submittedAt: row.submitted_at ? new Date(row.submitted_at as string | Date).toISOString() : '',
		purpose: String(row.purpose || 'general'),
		applicationId: row.application_id ? String(row.application_id) : null,
		studentId: row.student_id ? String(row.student_id) : null,
	}));
}

export async function saveAssignment(input: { familyId: string; id: string; answers: Record<string, string>; signature: string; confirm: boolean; submit: boolean; files?: Record<string, File> }): Promise<Result<{}, { fields: string[] }>> {
	await dbReady();
	const rows = await db()`
		select a.id, a.answers as saved, a.application_id, a.enrollment_id, a.teacher_applicant_id, f.questions, f.purpose from form_assignments a join school_forms f on f.id = a.form_id
		where a.id = ${input.id} and a.family_id = ${input.familyId} and a.status <> 'submitted'
			-- A closed application or enrollment closes its open forms (submitted ones stay as a record).
			and (a.status = 'submitted' or (
				(a.application_id is null or exists (select 1 from applications app where app.id = a.application_id and app.status in ('interview', 'approved')))
				and (f.purpose <> 'contract' or exists (select 1 from enrollments e where e.id = a.enrollment_id and e.status = 'pending'))))
	`;
	if (!rows[0]) return { ok: false, error: 'That form is not open for your family.', fields: [] };
	const questions = jsonValue<Question[]>(rows[0].questions, []);
	// File answers: a new upload replaces the earlier one; otherwise keep what was uploaded before.
	const saved = jsonValue<Record<string, string>>(rows[0].saved, {});
	for (const question of questions.filter((item) => item.type === 'file')) {
		const file = input.files?.[question.id];
		if (file && file.size) {
			if (file.size > 15 * 1024 * 1024) return { ok: false, error: 'Files must be 15 MB or smaller.', fields: [question.id] };
			const stored = await saveFlyerBytes(new Uint8Array(await file.arrayBuffer()), { name: file.name, contentType: file.type || 'application/octet-stream' }, 'doc');
			input.answers[question.id] = `${stored.key}|${stored.name}`;
		} else if (saved[question.id]) input.answers[question.id] = saved[question.id];
	}
	const fields: string[] = [];
	if (input.submit) {
		for (const question of questions) {
			if (question.required && !String(input.answers[question.id] || '').trim()) fields.push(question.id);
		}
		if (!input.signature.trim()) fields.push('signature');
		// A missing signature is the one thing to fix; the portal treats the signature as the confirmation.
		if (!input.confirm && input.signature.trim()) fields.push('confirm');
		if (fields.length) {
			await db()`update form_assignments set answers = ${db().json(input.answers)}, signature_name = ${input.signature}, status = 'draft' where id = ${input.id}`;
			return { ok: false, error: `Fix ${fields.length} ${fields.length === 1 ? 'thing' : 'things'} before you submit. Your answers are saved as a draft.`, fields };
		}
		await db()`update form_assignments set answers = ${db().json(input.answers)}, signature_name = ${input.signature}, status = 'submitted', signed_at = now(), submitted_at = now() where id = ${input.id}`;
		// Submitting the full application moves it along; signing an enrollment agreement enrolls that child.
		const { applicationFormSubmitted, agreementSigned } = await import('./applications.ts');
		if (rows[0].application_id) await applicationFormSubmitted(String(rows[0].application_id));
		if (rows[0].purpose === 'contract' && rows[0].enrollment_id) await agreementSigned(String(rows[0].enrollment_id), input.signature);
		if (rows[0].teacher_applicant_id) await (await import('./hiring.ts')).teacherFormSubmitted(String(rows[0].teacher_applicant_id));
		return { ok: true };
	}
	await db()`update form_assignments set answers = ${db().json(input.answers)}, signature_name = ${input.signature}, status = 'draft' where id = ${input.id}`;
	return { ok: true };
}

/** Take an event out of the website banner (the banner's own settings show again). */
export async function unfeatureEvent(id: string): Promise<void> {
	await dbReady();
	await db()`update events set feature_popup = false where id::text = ${id}`;
}

/** The event that takes over the website banner while it's upcoming. Only events on the website (Public) can. */
export async function featuredEvent() {
	await dbReady();
	const rows = await db()`
		select id, title, description, starts_at, ends_at, location, collect_rsvp, rsvp_url, flyer_key, flyer_name
		from events where feature_popup = true and show_on_website and coalesce(ends_at, starts_at + interval '3 hours') > now() order by starts_at limit 1
	`;
	const row = rows[0];
	if (!row) return null;
	return {
		id: String(row.id),
		title: String(row.title),
		description: String(row.description || ''),
		startsAt: new Date(row.starts_at as string | Date).toISOString(),
		endsAt: row.ends_at ? new Date(row.ends_at as string | Date).toISOString() : '',
		location: String(row.location || ''),
		rsvpUrl: row.collect_rsvp ? String(row.rsvp_url || `${portalOrigin()}/rsvp/${row.id}`) : '',
		flyerKey: String(row.flyer_key || ''),
		flyerName: String(row.flyer_name || ''),
	};
}

export async function websiteEvents() {
	await dbReady();
	const rows = await db()`select id, title, description, starts_at, location, collect_rsvp, rsvp_url from events where show_on_website = true and coalesce(ends_at, starts_at + interval '3 hours') > now() order by starts_at`;
	return rows.map((row) => ({ id: String(row.id), title: String(row.title), description: String(row.description || ''), startsAt: new Date(row.starts_at as string | Date).toISOString(), location: String(row.location || ''), rsvpUrl: row.collect_rsvp ? String(row.rsvp_url || `${portalOrigin()}/rsvp/${row.id}`) : '' }));
}

/**
 * A file a family uploaded as a form answer. Families can read their own;
 * staff (checked by the caller) can read any.
 */
export async function readFormFile(input: { assignmentId: string; questionId: string; familyId?: string }): Promise<{ data: Uint8Array; contentType: string; name: string } | null> {
	await dbReady();
	const [row] = await db()`select family_id, answers from form_assignments where id = ${input.assignmentId}`;
	if (!row || (input.familyId && String(row.family_id) !== input.familyId)) return null;
	const value = String(jsonValue<Record<string, string>>(row.answers, {})[input.questionId] ?? '');
	const key = value.split('|')[0];
	if (!/^doc\//.test(key)) return null;
	return readFlyerBytes(key);
}

import { db, dbReady } from './db.ts';
import { schoolYearOf } from './applications.ts';
import type { Result } from './result.ts';

/**
 * A school year's classes have one lifecycle (see classes-schema.ts):
 *
 * - Planning: a draft. Admins place students freely; teachers and families see nothing,
 *   and nothing is logged.
 * - Official: what teachers and families see once the year begins. Every roster change
 *   needs a confirmation (an effective date, optionally a reason) and is logged.
 * - Archived (derived, never stored): an Official year before the current one. Read-only.
 *
 * Classes belong to groupings the school names ("Humanities", "Math"); a student is in at
 * most one class per grouping per year. Each year picks the grouping that takes attendance:
 * its classes are kind 'homeroom', which every attendance, report card and export path
 * already reads. Nothing here sends email.
 */
export type YearStatus = 'planning' | 'official';
export type Grouping = { id: string; name: string; position: number };
export type SchoolYearInfo = {
	year: string; status: YearStatus; archived: boolean; current: boolean;
	madeOfficialAt: string | null; madeOfficialBy: string; primaryGroupingId: string | null;
};
export type PlaceInput = { from?: string | null; effectiveOn?: string; reason?: string; actor?: string };
export type PlaceError = 'confirm' | 'archived' | 'missing' | 'conflict';
type Sql = any;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const YEAR = /^\d{4}–\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSchoolYear = (value: string) => YEAR.test(value);
export const isUuid = (value: string) => UUID.test(value);
/** The default status of a year with no row: Official once it has begun, Planning before. */
export const defaultStatus = (year: string, current = schoolYearOf()): YearStatus => year <= current ? 'official' : 'planning';
const yearRange = (year: string) => ({ start: `${year.slice(0, 4)}-08-01`, end: `${Number(year.slice(0, 4)) + 1}-07-31` });

export async function listGroupings(): Promise<Grouping[]> {
	await dbReady();
	const rows = await db()`select id, name, position from class_groupings order by position, created_at`;
	return rows.map((row) => ({ id: String(row.id), name: String(row.name), position: Number(row.position) }));
}

/** The year's row, made with the default status and the first grouping taking attendance if it has none yet. */
export async function ensureSchoolYear(year: string, sql: Sql = db()): Promise<void> {
	const status = defaultStatus(year);
	await sql`insert into school_years (school_year, status, made_official_at, primary_grouping_id)
		values (${year}, ${status}, ${status === 'official' ? new Date().toISOString() : null}, (select id from class_groupings order by position, created_at limit 1))
		on conflict (school_year) do nothing`;
}

export async function schoolYearInfo(year: string, sql: Sql = db()): Promise<SchoolYearInfo> {
	await dbReady();
	const current = schoolYearOf();
	const [row] = await sql`select status, made_official_at, made_official_by, primary_grouping_id from school_years where school_year = ${year}`;
	// No row yet: the default status, attendance by the first grouping (what ensureSchoolYear will store).
	const [first] = row ? [] : await sql`select id from class_groupings order by position, created_at limit 1`;
	const status: YearStatus = row ? (row.status === 'official' ? 'official' : 'planning') : defaultStatus(year, current);
	return {
		year, status, current: year === current, archived: status === 'official' && year < current,
		madeOfficialAt: row?.made_official_at ? new Date(row.made_official_at).toISOString() : null,
		madeOfficialBy: String(row?.made_official_by || ''),
		primaryGroupingId: row ? (row.primary_grouping_id ? String(row.primary_grouping_id) : null) : first ? String(first.id) : null,
	};
}

/** Can teachers and families see this year's classes? */
export async function yearVisible(year: string): Promise<boolean> {
	return (await schoolYearInfo(year)).status === 'official';
}

/** The years the Classes page offers: last year if it had classes, this year, next year, and any later year with classes. */
export async function classYears(): Promise<SchoolYearInfo[]> {
	await dbReady();
	const current = schoolYearOf();
	const rows = await db()`select distinct school_year from classes union select school_year from school_years`;
	const previous = `${Number(current.slice(0, 4)) - 1}–${current.slice(2, 4)}`;
	const next = `${Number(current.slice(0, 4)) + 1}–${String(Number(current.slice(0, 4)) + 2).slice(2)}`;
	const years = new Set([current, next]);
	for (const row of rows) { const year = String(row.school_year); if (YEAR.test(year) && (year > current || year === previous)) years.add(year); }
	return Promise.all([...years].sort().map((year) => schoolYearInfo(year)));
}

/** Has the year begun in earnest? Attendance taken, or any score entered in its classes. */
export async function yearActivity(year: string, sql: Sql = db()): Promise<{ attendance: number; scores: number }> {
	const { start, end } = yearRange(year);
	const [row] = await sql`select
		(select count(*)::int from attendance where day between ${start}::date and ${end}::date) as attendance,
		(select count(*)::int from scores s join assignments a on a.id = s.assignment_id join courses co on co.id = a.course_id join classes cl on cl.id = co.class_id where cl.school_year = ${year}) as scores`;
	return { attendance: Number(row.attendance), scores: Number(row.scores) };
}

/**
 * Choose the grouping whose classes take attendance this year (null: none yet). Only while
 * the year has no attendance. Rewrites kind for this year's classes only, in one transaction.
 */
export async function setAttendanceGrouping(year: string, groupingId: string | null): Promise<Result> {
	await dbReady();
	if (!YEAR.test(year)) return { ok: false, error: 'Choose a school year.' };
	return db().begin(async (sql: Sql) => {
		await sql`select pg_advisory_xact_lock(hashtext(${`school-year:${year}`}))`;
		if (groupingId && (!UUID.test(groupingId) || !(await sql`select 1 from class_groupings where id = ${groupingId}`).length)) return { ok: false, error: 'That grouping no longer exists.' };
		if ((await yearActivity(year, sql)).attendance > 0) return { ok: false, error: `Attendance has been taken in ${year}, so the classes that take it can’t change.` };
		await ensureSchoolYear(year, sql);
		await sql`update school_years set primary_grouping_id = ${groupingId} where school_year = ${year}`;
		await syncKinds(sql, year);
		return { ok: true } as const;
	});
}

/** kind follows the year's attendance grouping: 'homeroom' for its classes, 'section' for the rest. */
export async function syncKinds(sql: Sql, year: string): Promise<void> {
	await sql`update classes c set kind = case when c.grouping_id is not null and c.grouping_id = y.primary_grouping_id then 'homeroom' else 'section' end
		from school_years y where y.school_year = c.school_year and c.school_year = ${year}
			and c.kind is distinct from (case when c.grouping_id is not null and c.grouping_id = y.primary_grouping_id then 'homeroom' else 'section' end)`;
}

export type OfficialCheck = { key: string; text: string }[];
/** What to look at before making a year official. Warnings only: nothing blocks. */
export async function officialWarnings(year: string): Promise<OfficialCheck> {
	await dbReady();
	const info = await schoolYearInfo(year);
	const out: OfficialCheck = [];
	const [grouping] = info.primaryGroupingId ? await db()`select name from class_groupings where id = ${info.primaryGroupingId}` : [];
	if (!grouping) out.push({ key: 'no-grouping', text: 'No attendance grouping chosen: no class will take attendance.' });
	const [unplaced, noTeacher, over, pending, doubled] = await Promise.all([
		grouping ? db()`select c.name from enrollments e join children c on c.id = e.child_id
			where e.school_year = ${year} and e.status = 'enrolled'
				and not exists (select 1 from class_students cs join classes cl on cl.id = cs.class_id where cs.child_id = e.child_id and cl.school_year = ${year} and cl.grouping_id = ${info.primaryGroupingId})
			order by c.name` : Promise.resolve([]),
		db()`select name from classes where school_year = ${year} and teacher_email = '' order by position, name`,
		db()`select c.name, c.capacity, count(cs.child_id)::int as n from classes c join class_students cs on cs.class_id = c.id
			where c.school_year = ${year} and c.capacity is not null group by c.id having count(cs.child_id) > c.capacity order by c.position, c.name`,
		db()`select distinct c.name from class_students cs join classes cl on cl.id = cs.class_id join children c on c.id = cs.child_id
			join enrollments e on e.child_id = cs.child_id and e.school_year = cl.school_year where cl.school_year = ${year} and e.status = 'pending' order by c.name`,
		doubledPlacements(year),
	]);
	const list = (rows: any[]) => { const names = rows.map((row) => String(row.name)); return names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', '); };
	if (unplaced.length) out.push({ key: 'unplaced', text: `${unplaced.length} enrolled ${unplaced.length === 1 ? 'student isn’t' : 'students aren’t'} in a ${grouping.name} class: ${list(unplaced)}.` });
	if (noTeacher.length) out.push({ key: 'no-teacher', text: `${noTeacher.length === 1 ? '1 class has' : `${noTeacher.length} classes have`} no teacher: ${list(noTeacher)}.` });
	if (over.length) out.push({ key: 'over', text: `Over capacity: ${over.map((row) => `${row.name} (${row.n}/${row.capacity})`).join(', ')}.` });
	if (pending.length) out.push({ key: 'pending', text: `${pending.length} placed ${pending.length === 1 ? 'student hasn’t' : 'students haven’t'} finished enrolling: ${list(pending)}.` });
	if (doubled.length) out.push({ key: 'doubled', text: `In two classes of one grouping: ${doubled.map((row) => row.name).join(', ')}.` });
	return out;
}

/** Make the year official: teachers and families see its classes once it begins. No email is sent. */
export async function makeOfficial(year: string, actor: string): Promise<Result> {
	await dbReady();
	if (!YEAR.test(year)) return { ok: false, error: 'Choose a school year.' };
	await ensureSchoolYear(year);
	await db()`update school_years set status = 'official', made_official_at = now(), made_official_by = ${actor.trim().toLowerCase()} where school_year = ${year} and status <> 'official'`;
	return { ok: true };
}

/** Back to Planning: only before any attendance or score in the year. */
export async function revertToPlanning(year: string): Promise<Result> {
	await dbReady();
	if (!YEAR.test(year)) return { ok: false, error: 'Choose a school year.' };
	return db().begin(async (sql: Sql) => {
		await sql`select pg_advisory_xact_lock(hashtext(${`school-year:${year}`}))`;
		const activity = await yearActivity(year, sql);
		if (activity.attendance || activity.scores) return { ok: false, error: `${year} already has ${activity.attendance ? 'attendance' : 'grades'}, so it stays official.` };
		await ensureSchoolYear(year, sql);
		await sql`update school_years set status = 'planning', made_official_at = null, made_official_by = '' where school_year = ${year}`;
		return { ok: true } as const;
	});
}

/** Children in two classes of one grouping in a year (older data the migration left for a person to fix). */
export async function doubledPlacements(year: string): Promise<{ id: string; name: string }[]> {
	const rows = await db()`select c.id, c.name from class_students cs join classes cl on cl.id = cs.class_id join children c on c.id = cs.child_id
		where cl.school_year = ${year} and cl.grouping_id is not null group by c.id, c.name, cl.grouping_id having count(*) > 1 order by c.name`;
	return [...new Map(rows.map((row) => [String(row.id), { id: String(row.id), name: String(row.name) }])).values()];
}

/** Once a doubled child is down to one class, that row gets its year and grouping back. */
async function repairPlacement(sql: Sql, childId: string, year: string): Promise<void> {
	await sql`with placed as (
			select cs.class_id, c.grouping_id, count(*) over (partition by c.grouping_id) as n
			from class_students cs join classes c on c.id = cs.class_id where cs.child_id = ${childId} and c.school_year = ${year} and c.grouping_id is not null)
		update class_students cs set school_year = ${year}, grouping_id = p.grouping_id from placed p
		where cs.child_id = ${childId} and cs.class_id = p.class_id and p.n = 1 and cs.grouping_id is distinct from p.grouping_id`;
}

/**
 * The one way a student joins, moves between or leaves classes. To a class: leaves any
 * other class of the same grouping that year (and `from`, if given). classId null: leaves
 * `from`. An Official year needs `effectiveOn` (the confirmation) and logs the change;
 * Planning logs nothing; an archived year is read-only.
 */
export async function placeStudent(childId: string, classId: string | null, input: PlaceInput = {}): Promise<Result<{ logged: boolean }, { code: PlaceError }>> {
	await dbReady();
	return db().begin((sql: Sql) => placeIn(sql, childId, classId, input));
}

export async function placeIn(sql: Sql, childId: string, classId: string | null, input: PlaceInput): Promise<Result<{ logged: boolean }, { code: PlaceError }>> {
	const ids = [classId, input.from].filter(Boolean) as string[];
	if (!ids.length) return { ok: false, error: 'Choose a class.', code: 'missing' };
	if (![childId, ...ids].every((id) => UUID.test(id))) return { ok: false, error: 'That student or class no longer exists. Reload the page.', code: 'missing' };
	const classes = await sql`select id, school_year, grouping_id, name from classes where id = any(${ids}::uuid[])`;
	const to = classId ? classes.find((row: any) => String(row.id) === classId) : null;
	const fromRow = input.from ? classes.find((row: any) => String(row.id) === input.from) : null;
	if ((classId && !to) || (input.from && !fromRow)) return { ok: false, error: 'That class no longer exists. Reload the page.', code: 'missing' };
	const year = String((to ?? fromRow).school_year);
	if (to && fromRow && String(fromRow.school_year) !== year) return { ok: false, error: 'Both classes must be in the same school year.', code: 'missing' };
	const [child] = await sql`select id from children where id = ${childId}`;
	if (!child) return { ok: false, error: 'That student no longer exists.', code: 'missing' };
	// One change at a time per student and year.
	await sql`select pg_advisory_xact_lock(hashtext(${`place:${childId}:${year}`}))`;
	// Where the student is now: the given class, and any other class of the same grouping this year.
	const leaving = (await sql`select cs.class_id from class_students cs join classes c on c.id = cs.class_id
		where cs.child_id = ${childId} and (
			cs.class_id = ${input.from ?? null}
			or (${to?.grouping_id ?? null}::uuid is not null and c.school_year = ${year} and c.grouping_id = ${to?.grouping_id ?? null}))`)
		.map((row: any) => String(row.class_id)).filter((id: string) => id !== classId);
	const already = classId ? (await sql`select 1 from class_students where class_id = ${classId} and child_id = ${childId}`).length > 0 : false;
	if (!leaving.length && (already || !classId)) return { ok: true, logged: false };
	const info = await schoolYearInfo(year, sql);
	if (info.archived) return { ok: false, error: `${year} is archived. Its classes can’t change.`, code: 'archived' };
	const effectiveOn = String(input.effectiveOn ?? '').trim();
	if (info.status === 'official' && !DAY.test(effectiveOn)) return { ok: false, error: `${year} is official: confirm the change with an effective date.`, code: 'confirm' };
	if (leaving.length) await sql`delete from class_students where child_id = ${childId} and class_id = any(${leaving}::uuid[])`;
	if (classId && !already) await sql`insert into class_students (class_id, child_id) values (${classId}, ${childId})`;
	await repairPlacement(sql, childId, year);
	if (info.status !== 'official') return { ok: true, logged: false };
	const reason = String(input.reason ?? '').trim().slice(0, 500);
	const actor = String(input.actor ?? '').trim().toLowerCase();
	// A move is one event; leaving two classes at once (older doubled data) logs each.
	const froms: (string | null)[] = leaving.length ? leaving : [null];
	for (const [index, from] of froms.entries()) {
		const toId = index === 0 && !already ? classId : null;
		await sql`insert into class_roster_events (child_id, school_year, from_class_id, to_class_id, effective_on, reason, actor_email, from_name, to_name)
			values (${childId}, ${year}, ${from}, ${toId}, ${effectiveOn}::date, ${reason}, ${actor},
				coalesce((select name from classes where id = ${from}), ''), coalesce((select name from classes where id = ${toId}), ''))`;
	}
	return { ok: true, logged: true };
}

export type BoardStudent = { id: string; name: string; grade: string; status: string };
export type BoardClass = {
	id: string; name: string; description: string; grade: string; teacherEmail: string; teacherName: string;
	capacity: number | null; students: BoardStudent[];
};
/** A grouping's classes for a year with who's in each, and enrolled (or pending) students in none of them. */
export async function placementBoard(year: string, groupingId: string): Promise<{ classes: BoardClass[]; unplaced: BoardStudent[] }> {
	await dbReady();
	const [classes, placed, unplaced, people] = await Promise.all([
		db()`select id, name, description, grade, teacher_email, capacity from classes where school_year = ${year} and grouping_id = ${groupingId}
			order by position, array_position(array['K','1','2','3','4','5','6','7','8','9','10','11','12'], upper(grade)), name`,
		db()`select cs.class_id, c.id, c.name, coalesce(nullif(e.grade, ''), c.grade) as grade, coalesce(e.status, '') as status
			from class_students cs join classes cl on cl.id = cs.class_id join children c on c.id = cs.child_id
			left join enrollments e on e.child_id = c.id and e.school_year = cl.school_year
			where cl.school_year = ${year} and cl.grouping_id = ${groupingId} order by c.name`,
		db()`select c.id, c.name, coalesce(nullif(e.grade, ''), c.grade) as grade, e.status from enrollments e join children c on c.id = e.child_id
			where e.school_year = ${year} and e.status in ('enrolled', 'pending')
				and not exists (select 1 from class_students cs join classes cl on cl.id = cs.class_id where cs.child_id = e.child_id and cl.school_year = ${year} and cl.grouping_id = ${groupingId})
			order by array_position(array['K','1','2','3','4','5','6','7','8','9','10','11','12'], upper(coalesce(nullif(e.grade, ''), c.grade))), c.name`,
		db()`select e.email, coalesce(nullif(p.name, ''), nullif(e.label, ''), nullif(f.name, ''), e.email) as name from family_emails e join families f on f.id = e.family_id left join family_people p on p.id = e.person_id where 'staff' = any(e.roles) or 'admin' = any(e.roles)`,
	]);
	const names = new Map(people.map((row) => [String(row.email), String(row.name)]));
	const student = (row: any): BoardStudent => ({ id: String(row.id), name: String(row.name), grade: String(row.grade || ''), status: String(row.status || '') });
	return {
		classes: classes.map((row) => ({
			id: String(row.id), name: String(row.name), description: String(row.description || ''), grade: String(row.grade || ''),
			teacherEmail: String(row.teacher_email || ''), teacherName: names.get(String(row.teacher_email)) ?? String(row.teacher_email || ''),
			capacity: row.capacity == null ? null : Number(row.capacity),
			students: placed.filter((item) => String(item.class_id) === String(row.id)).map(student),
		})),
		unplaced: unplaced.map(student),
	};
}

/** The roster log for a year, newest first (raw ids; the history view reads rosterHistory in class-plans.ts). */
export async function rosterEvents(year: string): Promise<{ childId: string; fromClassId: string | null; toClassId: string | null; effectiveOn: string; reason: string; actor: string }[]> {
	await dbReady();
	const rows = await db()`select child_id, from_class_id, to_class_id, effective_on::text, reason, actor_email from class_roster_events where school_year = ${year} order by created_at desc, id`;
	return rows.map((row) => ({ childId: String(row.child_id), fromClassId: row.from_class_id ? String(row.from_class_id) : null, toClassId: row.to_class_id ? String(row.to_class_id) : null, effectiveOn: String(row.effective_on), reason: String(row.reason), actor: String(row.actor_email) }));
}

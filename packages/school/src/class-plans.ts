import { db, dbReady } from './db.ts';
import { shiftSchoolYear } from './applications.ts';
import type { Result } from './result.ts';
import { isSchoolYear, isUuid, placeIn, schoolYearInfo, syncKinds, type PlaceInput } from './class-years.ts';

/**
 * Planning a school year (see class-years.ts for the lifecycle):
 *
 * - Carry forward: "Start planning" copies last year's classes (name, description, grade,
 *   grouping, capacity, position, teacher, subjects with weights) into the new year, each
 *   remembering where it came from (`carried_from`), plus the year's attendance grouping.
 *   Rosters are never copied. Running it again copies only classes not yet carried.
 * - Suggestions, Planning only and never binding: the class a student was in last year,
 *   and two helpers that place unplaced students (the class continuing last year's, or the
 *   class for their grade). Both only add: nobody already placed is moved or removed.
 * - Groupings: the school names them, orders them, renames them, and deletes one only
 *   while no class uses it.
 * - The roster history of an Official year, read from class_roster_events.
 *
 * Nothing here sends email.
 */
type Sql = any;
const ACTIVE = ['enrolled', 'pending'];
const GRADES = ['K', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];

// ---------- Carry forward ----------

/** What "Start planning" would do for a year: last year, and how many of its classes aren't carried yet. */
export async function carryForwardPreview(year: string): Promise<{ from: string; classes: number; pending: number }> {
	await dbReady();
	const from = shiftSchoolYear(year, -1);
	const [row] = await db()`select count(*)::int as classes,
		count(*) filter (where not exists (select 1 from classes n where n.school_year = ${year} and n.carried_from = c.id))::int as pending
		from classes c where c.school_year = ${from}`;
	return { from, classes: Number(row.classes), pending: Number(row.pending) };
}

/**
 * Start planning a year from the one before: copy each class not yet carried, with its
 * teacher and subjects, and the year's attendance grouping. Students stay behind. Only for
 * a Planning year; running it twice creates nothing new.
 */
export async function startPlanning(year: string): Promise<Result<{ created: number; from: string }>> {
	await dbReady();
	if (!isSchoolYear(year)) return { ok: false, error: 'Choose a school year.' };
	const from = shiftSchoolYear(year, -1);
	return db().begin(async (sql: Sql) => {
		await sql`select pg_advisory_xact_lock(hashtext(${`school-year:${year}`}))`;
		const info = await schoolYearInfo(year, sql);
		if (info.status !== 'planning') return { ok: false, error: `${year} is already official. Classes are copied forward only into a year still in planning.` } as const;
		const [prior] = await sql`select primary_grouping_id from school_years where school_year = ${from}`;
		const [{ n: existing }] = await sql`select count(*)::int as n from classes where school_year = ${year}`;
		const primary = prior?.primary_grouping_id ?? info.primaryGroupingId ?? null;
		await sql`insert into school_years (school_year, status, primary_grouping_id) values (${year}, 'planning', ${primary}) on conflict (school_year) do nothing`;
		// A year with nothing in it yet takes attendance the way last year did.
		if (prior && !Number(existing)) await sql`update school_years set primary_grouping_id = ${prior.primary_grouping_id} where school_year = ${year}`;
		const copied = await sql`insert into classes (id, school_year, name, grade, kind, teacher_email, grouping_id, capacity, position, description, carried_from)
			select gen_random_uuid(), ${year}, c.name, c.grade, 'section', c.teacher_email, c.grouping_id, c.capacity, c.position, c.description, c.id
			from classes c where c.school_year = ${from}
			on conflict (school_year, carried_from) where carried_from is not null do nothing
			returning id, carried_from`;
		for (const row of copied) {
			await sql`insert into courses (id, class_id, subject, teacher_email, grading, weights, position)
				select gen_random_uuid(), ${row.id}, subject, teacher_email, grading, weights, position from courses where class_id = ${row.carried_from}`;
		}
		await syncKinds(sql, year);
		return { ok: true, created: copied.length, from } as const;
	});
}

// ---------- Suggestions (Planning only) ----------

export type PlacementHint = { lastClassId: string; lastClassName: string; nextClassId: string | null };
/**
 * For each student not yet in a class of this grouping: the class of the same grouping they
 * were in last year, and this year's class carried from it (if any).
 */
export async function placementHints(year: string, groupingId: string): Promise<Map<string, PlacementHint>> {
	await dbReady();
	if (!isUuid(groupingId)) return new Map();
	const from = shiftSchoolYear(year, -1);
	const rows = await db()`select distinct on (e.child_id) e.child_id, last.id as last_id, last.name as last_name, nxt.id as next_id
		from enrollments e
		join class_students cs on cs.child_id = e.child_id
		join classes last on last.id = cs.class_id and last.school_year = ${from} and last.grouping_id = ${groupingId}
		left join classes nxt on nxt.carried_from = last.id and nxt.school_year = ${year} and nxt.grouping_id = ${groupingId}
		where e.school_year = ${year} and e.status = any(${ACTIVE})
			and not exists (select 1 from class_students p join classes pc on pc.id = p.class_id where p.child_id = e.child_id and pc.school_year = ${year} and pc.grouping_id = ${groupingId})
		order by e.child_id, last.name`;
	return new Map(rows.map((row) => [String(row.child_id), { lastClassId: String(row.last_id), lastClassName: String(row.last_name), nextClassId: row.next_id ? String(row.next_id) : null }]));
}

/** Unplaced students (of this grouping) whose grade matches exactly one of its classes with a grade. */
async function gradeMatches(sql: Sql, year: string, groupingId: string): Promise<{ matches: { childId: string; classId: string }[]; ambiguous: number }> {
	const classes = await sql`select id, upper(grade) as grade from classes where school_year = ${year} and grouping_id = ${groupingId} and grade <> ''`;
	const byGrade = new Map<string, string[]>();
	for (const row of classes) byGrade.set(String(row.grade), [...(byGrade.get(String(row.grade)) ?? []), String(row.id)]);
	const students = await sql`select c.id, upper(coalesce(nullif(e.grade, ''), c.grade)) as grade from enrollments e join children c on c.id = e.child_id
		where e.school_year = ${year} and e.status = any(${ACTIVE}) and c.kind = 'student'
			and not exists (select 1 from class_students p join classes pc on pc.id = p.class_id where p.child_id = e.child_id and pc.school_year = ${year} and pc.grouping_id = ${groupingId})
		order by array_position(${GRADES}::text[], upper(coalesce(nullif(e.grade, ''), c.grade))), c.name`;
	const matches: { childId: string; classId: string }[] = [];
	let ambiguous = 0;
	for (const row of students) {
		const options = byGrade.get(String(row.grade || '')) ?? [];
		if (options.length === 1) matches.push({ childId: String(row.id), classId: options[0] });
		else if (options.length > 1) ambiguous += 1;
	}
	return { matches, ambiguous };
}

/** How many unplaced students each helper would place right now. */
export async function suggestionCounts(year: string, groupingId: string): Promise<{ returning: number; byGrade: number }> {
	await dbReady();
	if (!isUuid(groupingId)) return { returning: 0, byGrade: 0 };
	const [hints, grades] = await Promise.all([placementHints(year, groupingId), gradeMatches(db(), year, groupingId)]);
	return { returning: [...hints.values()].filter((hint) => hint.nextClassId).length, byGrade: grades.matches.length };
}

async function planningOnly(sql: Sql, year: string): Promise<string | null> {
	const info = await schoolYearInfo(year, sql);
	return info.status === 'planning' ? null : `${year} is official. Suggestions only place students while a year is in planning.`;
}

/** Place each unplaced returning student in the class carried from last year's. Adds only. */
export async function placeReturning(year: string, groupingId: string, input: PlaceInput = {}): Promise<Result<{ placed: number }>> {
	await dbReady();
	if (!isSchoolYear(year) || !isUuid(groupingId)) return { ok: false, error: 'Choose a school year and grouping.' };
	const hints = await placementHints(year, groupingId);
	return db().begin(async (sql: Sql) => {
		const refused = await planningOnly(sql, year);
		if (refused) return { ok: false, error: refused } as const;
		let placed = 0;
		for (const [childId, hint] of hints) {
			if (!hint.nextClassId) continue;
			// Checked again inside the transaction: someone may have placed them meanwhile.
			if ((await sql`select 1 from class_students cs join classes c on c.id = cs.class_id where cs.child_id = ${childId} and c.school_year = ${year} and c.grouping_id = ${groupingId}`).length) continue;
			const outcome = await placeIn(sql, childId, hint.nextClassId, { ...input, from: null });
			if (!outcome.ok) throw Object.assign(new Error(outcome.error), { result: outcome });
			placed += 1;
		}
		return { ok: true, placed } as const;
	}).catch((error: any) => { if (error?.result) return error.result; throw error; });
}

/**
 * Place unplaced students in the class for their grade (classes with a grade only; mixed
 * classes are skipped, and so is a grade with two classes). Adds only. `sql` and an Official
 * year's confirmation are for the one-class-per-grade starter.
 */
export async function placeByGradeIn(sql: Sql, year: string, groupingId: string, input: PlaceInput = {}): Promise<{ placed: number; ambiguous: number }> {
	const { matches, ambiguous } = await gradeMatches(sql, year, groupingId);
	for (const match of matches) {
		const outcome = await placeIn(sql, match.childId, match.classId, { ...input, from: null });
		if (!outcome.ok) throw Object.assign(new Error(outcome.error), { result: outcome });
	}
	return { placed: matches.length, ambiguous };
}

export async function placeByGrade(year: string, groupingId: string, input: PlaceInput = {}): Promise<Result<{ placed: number; ambiguous: number }>> {
	await dbReady();
	if (!isSchoolYear(year) || !isUuid(groupingId)) return { ok: false, error: 'Choose a school year and grouping.' };
	return db().begin(async (sql: Sql) => {
		await sql`select pg_advisory_xact_lock(hashtext(${`school-year:${year}`}))`;
		const refused = await planningOnly(sql, year);
		if (refused) return { ok: false, error: refused } as const;
		return { ok: true, ...(await placeByGradeIn(sql, year, groupingId, input)) } as const;
	}).catch((error: any) => { if (error?.result) return error.result; throw error; });
}

// ---------- Groupings ----------

export type GroupingUse = { id: string; name: string; position: number; classes: number; years: string[]; attendanceYears: string[] };
/** Every grouping with how many classes use it (and in which years), and the years it takes attendance. */
export async function groupingUsage(): Promise<GroupingUse[]> {
	await dbReady();
	const rows = await db()`select g.id, g.name, g.position,
		(select count(*)::int from classes c where c.grouping_id = g.id) as classes,
		coalesce((select array_agg(distinct c.school_year order by c.school_year) from classes c where c.grouping_id = g.id), '{}') as years,
		coalesce((select array_agg(y.school_year order by y.school_year) from school_years y where y.primary_grouping_id = g.id), '{}') as attendance
		from class_groupings g order by g.position, g.created_at`;
	return rows.map((row) => ({ id: String(row.id), name: String(row.name), position: Number(row.position), classes: Number(row.classes), years: (row.years ?? []).map(String), attendanceYears: (row.attendance ?? []).map(String) }));
}

/** Add a grouping (at the end) or rename one. Names are unique, ignoring case. */
export async function saveGrouping(input: { id?: string; name: string }): Promise<Result<{ id: string }>> {
	await dbReady();
	const name = input.name.trim().replace(/\s+/g, ' ').slice(0, 60);
	if (!name) return { ok: false, error: 'Name the grouping.' };
	if (input.id && !isUuid(input.id)) return { ok: false, error: 'That grouping no longer exists.' };
	const [clash] = await db()`select id from class_groupings where lower(name) = lower(${name}) and id is distinct from ${input.id ?? null}::uuid`;
	if (clash) return { ok: false, error: `There’s already a grouping named ${name}.` };
	if (input.id) {
		const [row] = await db()`update class_groupings set name = ${name} where id = ${input.id} returning id`;
		return row ? { ok: true, id: String(row.id) } : { ok: false, error: 'That grouping no longer exists.' };
	}
	const [row] = await db()`insert into class_groupings (name, position) values (${name}, (select coalesce(max(position), -1) + 1 from class_groupings)) returning id`;
	return { ok: true, id: String(row.id) };
}

/** Move a grouping one place earlier (-1) or later (1). */
export async function moveGrouping(id: string, by: -1 | 1): Promise<Result> {
	await dbReady();
	if (!isUuid(id)) return { ok: false, error: 'That grouping no longer exists.' };
	return db().begin(async (sql: Sql) => {
		await sql`select pg_advisory_xact_lock(hashtext('class-groupings'))`;
		const rows = (await sql`select id from class_groupings order by position, created_at`).map((row: any) => String(row.id));
		const at = rows.indexOf(id);
		if (at < 0) return { ok: false, error: 'That grouping no longer exists.' } as const;
		const to = at + by;
		if (to >= 0 && to < rows.length) [rows[at], rows[to]] = [rows[to], rows[at]];
		for (const [position, rowId] of rows.entries()) await sql`update class_groupings set position = ${position} where id = ${rowId} and position is distinct from ${position}`;
		return { ok: true } as const;
	});
}

/** Delete a grouping, only while no class (in any year) uses it and no year takes attendance by it. */
export async function deleteGrouping(id: string): Promise<Result> {
	await dbReady();
	if (!isUuid(id)) return { ok: false, error: 'That grouping no longer exists.' };
	return db().begin(async (sql: Sql) => {
		await sql`select pg_advisory_xact_lock(hashtext('class-groupings'))`;
		const [row] = await sql`select name,
			(select count(*)::int from classes where grouping_id = ${id}) as classes,
			(select string_agg(school_year, ', ' order by school_year) from school_years where primary_grouping_id = ${id}) as attendance
			from class_groupings where id = ${id} for update`;
		if (!row) return { ok: true } as const;
		if (Number(row.classes)) return { ok: false, error: `${row.name} has ${row.classes === 1 ? '1 class' : `${row.classes} classes`}, so it stays. Move or delete ${row.classes === 1 ? 'it' : 'them'} first.` } as const;
		if (row.attendance) return { ok: false, error: `${row.name} takes attendance in ${row.attendance}. Choose another grouping for attendance first.` } as const;
		await sql`delete from class_groupings where id = ${id}`;
		return { ok: true } as const;
	});
}

// ---------- Roster history ----------

export type RosterChange = {
	id: string; childId: string; childName: string; fromClassId: string | null; fromName: string; toClassId: string | null; toName: string;
	effectiveOn: string; reason: string; actorEmail: string; actorName: string; at: string;
};
/** An Official year's roster changes, newest first; with classId, only those into or out of that class. */
export async function rosterHistory(year: string, classId?: string): Promise<RosterChange[]> {
	await dbReady();
	if (classId && !isUuid(classId)) return [];
	const rows = await db()`select ev.id, ev.child_id, c.name as child_name, ev.from_class_id, ev.to_class_id,
			coalesce(fc.name, nullif(ev.from_name, '')) as from_name, coalesce(tc.name, nullif(ev.to_name, '')) as to_name,
			ev.effective_on::text as effective_on, ev.reason, ev.actor_email, ev.created_at,
			(select coalesce(nullif(p.name, ''), nullif(e.label, ''), nullif(f.name, ''), e.email) from family_emails e join families f on f.id = e.family_id left join family_people p on p.id = e.person_id where e.email = ev.actor_email limit 1) as actor_name
		from class_roster_events ev join children c on c.id = ev.child_id
		left join classes fc on fc.id = ev.from_class_id left join classes tc on tc.id = ev.to_class_id
		where ev.school_year = ${year} ${classId ? db()`and (ev.from_class_id = ${classId} or ev.to_class_id = ${classId})` : db()``}
		order by ev.created_at desc, ev.id limit 500`;
	return rows.map((row) => ({
		id: String(row.id), childId: String(row.child_id), childName: String(row.child_name),
		fromClassId: row.from_class_id ? String(row.from_class_id) : null, fromName: String(row.from_name ?? ''),
		toClassId: row.to_class_id ? String(row.to_class_id) : null, toName: String(row.to_name ?? ''),
		effectiveOn: String(row.effective_on), reason: String(row.reason || ''), actorEmail: String(row.actor_email || ''),
		actorName: String(row.actor_name || row.actor_email || ''), at: new Date(row.created_at).toISOString(),
	}));
}

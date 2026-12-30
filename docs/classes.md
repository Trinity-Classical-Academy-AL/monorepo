# Classes: groupings, year lifecycle, placement

One `classes` table serves multi-age cohorts and traditional classes (grade homerooms,
subject sections), side by side or changing from year to year. Code: `packages/school/src/class-years.ts`
(lifecycle, placement), `class-plans.ts` (rollover, suggestions, groupings, roster history),
`classroom.ts` (classes, rosters, courses), schema in `classes-schema.ts`.
Admin page: `/admin/classes?year=…&group=…&view=board|list`.

## Model

- **Groupings** (`class_groupings`): admin-named sets of classes, e.g. "Humanities", later "Math".
  A student is in at most one class per grouping per year. This is a database rule:
  `class_students` carries the class's `school_year` and `grouping_id` (filled by a trigger) under a
  unique index. Classes with no grouping (an elective) have no such limit.
- **Attendance grouping, per year** (`school_years.primary_grouping_id`): its classes are
  `kind = 'homeroom'`, all others `'section'`. Every existing homeroom path (attendance, export, report
  cards, homeroom teacher, overview, staff roster) keeps reading `kind`. It can change only while the
  year has no attendance, and only that year's classes change.
- **Class fields**: `capacity` (soft, null = no limit; over shows `12/10`, never blocks), `position`,
  `description`, `carried_from` (the class it was copied from last year).
- **User copy** never says "Homeroom" or "Section": a class is labeled by its grouping's name.
  The migration names the first grouping "Homeroom"; rename it (e.g. "Humanities") under **Groupings**.

## Year lifecycle

| State | Stored | Admin | Teachers and families |
| --- | --- | --- | --- |
| Planning | `school_years.status = 'planning'` | Place freely; nothing logged | See nothing |
| Official | `status = 'official'` | Every roster add/move/remove needs an effective date (optional reason); logged in `class_roster_events` | See it once the year begins |
| Archived | Derived: Official and before the current year | Read-only | As Official |

- A year with no row counts as Official once it has begun, Planning if in the future
  (`school_year_visible()` in SQL, `defaultStatus()` in TS).
- **Make official** is manual and shows warnings only (unplaced enrolled students, classes without a
  teacher, over capacity, pending students placed, no attendance grouping). **No email** is sent by it,
  or by any placement.
- **Back to planning** only while the year has no attendance and no scores.

## Placement

`placeStudent(childId, classId | null, { from, effectiveOn, reason, actor })` is the one writer: it
leaves any other class of the same grouping that year, refuses an Official change without
`effectiveOn` (`code: 'confirm'`), refuses Archived years, and logs only Official changes. `setRoster`
diffs a class's checkbox roster through it in one transaction (all or nothing).

## Migration notes

Additive and rerunnable. Once (marker `classes_lifecycle_v1`): a "Homeroom" grouping if none exists,
and a `school_years` row per year that has classes (Official if begun, else Planning) taking attendance
by it. Every run: homerooms without a grouping join their year's attendance grouping; roster rows get
their class's year and grouping, except a child found in two classes of one grouping (older data),
whose rows keep a null grouping and are flagged on the Classes page until placed once.

## Starting a year

- **Start planning YYYY–YY** (an empty Planning year whose year before has classes) copies each of
  last year's classes: name, description, grade, grouping, capacity, position, teacher, and subjects
  with their weights, each with `carried_from` set; and the year's attendance grouping. Students are
  never copied. Idempotent through the unique `(school_year, carried_from)` index: running it again
  copies only classes not carried yet (the header then offers "Copy N classes from …"). Only into a
  Planning year (`startPlanning`).
- **Create one class per grade** is offered only when the year before has no classes: one class per
  grade among the year's enrolled and pending students, in the attendance grouping, with the usual
  subjects, then each student placed in their grade's class (`createGradeClasses`). Opt-in; nothing
  is created until it's clicked. It replaces the old automatic "Set up classes".

## Suggestions (Planning only, never binding)

- Each unplaced card shows **last year: <class>** (their class of the same grouping last year).
- **Place N in last year's class** places returning students in the class carried from last year's
  (matched by `carried_from`). **Place N by grade** places students in the class for their grade,
  using only classes with a grade (mixed classes never), and skipping a grade with two classes.
- Both only add: a student already placed in the grouping is never moved or removed. Both go through
  `placeIn`, and refuse once the year is Official.

## Groupings

**Groupings** on the Classes page: add, rename (unique, ignoring case), reorder (the Board's order),
and delete only while no class in any year uses it and no year takes attendance by it. There is no
archived flag: the grouping picker (Board and List) lists only groupings with classes in the selected
year (plus the attendance grouping), so a retired grouping drops out of new years and stays in old
ones; the class sheet's dropdown lists all. The picker is hidden while only one is in use.

## Deleting a class

`deleteClass` refuses, with the reason, when the class's subjects have assignments or scores (deleting
would erase them), or when the year is Official and the class still has students (move them first;
each move is logged). Otherwise the class and its subjects are deleted; attendance is kept.

## Roster history

An Official year shows **Roster history** (and the class sheet a per-class list): who moved, from
which class to which, the effective date, who made the change, when, and why, read from
`class_roster_events`. Events keep the class names at the time (`from_name`, `to_name`), so a later
rename or delete doesn't blank the history.

## Who sees what

Teachers, families and students never see a Planning year's classes. Gated with
`school_year_visible()`: `teachingFor` (staff classes, attendance, report cards, attendance export,
class messages), `canTeach` (gradebook and course pages, even by URL), `canSeeChild`, `childTeachers`,
`homeroomTeacher` (absence reports), `staffRoster`, `weekAgenda`, `childGrades`, message threads and
unread counts, teacher grade groups and reachable families. Admin pages see every year.

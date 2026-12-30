// Classes lifecycle: school years (Planning, then Official), class groupings and the
// roster log. See classes.ts. No imports: schema.ts reads this at load.
//
// - A school year is Planning (a draft only admins see) or Official. A year with no
//   row counts as Official if it has started (on or before the current year), else Planning.
// - Classes belong to an admin-named grouping ("Humanities", later "Math"). A student
//   is in at most one class per grouping per year; class_students carries the class's
//   year and grouping so that rule is a unique index. Ungrouped classes are free-form.
// - Each year names the grouping that takes attendance (primary_grouping_id); its
//   classes are kind 'homeroom', every other class 'section'.
// - Roster changes to an Official year are logged in class_roster_events (append-only).
//
// Every statement is safe to rerun, on an empty database and on one with data.
export const CLASSES_LIFECYCLE_SQL = `
create table if not exists class_groupings (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  position integer not null default 0,
  created_at timestamptz not null default now()
);
create unique index if not exists class_groupings_name on class_groupings (lower(name));
create table if not exists school_years (
  school_year text primary key,
  status text not null default 'planning' check (status in ('planning', 'official')),
  made_official_at timestamptz,
  made_official_by text not null default '',
  primary_grouping_id uuid references class_groupings(id) on delete set null
);
alter table school_years add column if not exists primary_grouping_id uuid references class_groupings(id) on delete set null;

alter table classes add column if not exists grouping_id uuid references class_groupings(id) on delete set null;
alter table classes add column if not exists capacity integer check (capacity is null or capacity >= 0);
alter table classes add column if not exists position integer not null default 0;
alter table classes add column if not exists description text not null default '';
alter table classes add column if not exists carried_from uuid references classes(id) on delete set null;
create unique index if not exists classes_carried_once on classes (school_year, carried_from) where carried_from is not null;
create index if not exists classes_year on classes (school_year, grouping_id);

-- The class's year and grouping, copied so "one class per grouping per year" is a real constraint.
-- A null grouping_id (an ungrouped class) is never constrained.
alter table class_students add column if not exists school_year text;
alter table class_students add column if not exists grouping_id uuid;
create unique index if not exists class_students_one_per_grouping on class_students (child_id, school_year, grouping_id);

create table if not exists class_roster_events (
  id uuid primary key default gen_random_uuid(),
  child_id uuid not null references children(id) on delete cascade,
  school_year text not null,
  from_class_id uuid references classes(id) on delete set null,
  to_class_id uuid references classes(id) on delete set null,
  effective_on date not null default current_date,
  reason text not null default '',
  actor_email text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists class_roster_events_year on class_roster_events (school_year, child_id, created_at);
-- The class names at the time, so the history still reads after a class is renamed away or deleted.
alter table class_roster_events add column if not exists from_name text not null default '';
alter table class_roster_events add column if not exists to_name text not null default '';
update class_roster_events ev set from_name = c.name from classes c where c.id = ev.from_class_id and ev.from_name = '';
update class_roster_events ev set to_name = c.name from classes c where c.id = ev.to_class_id and ev.to_name = '';

-- Is this year's classes visible to teachers and families? Official, or (with no row) already begun.
create or replace function school_year_visible(yr text) returns boolean language sql stable as $$
  select coalesce(
    (select y.status = 'official' from school_years y where y.school_year = yr),
    yr <= school_year_of((now() at time zone 'America/Chicago')::date)
  )
$$;

-- A new roster row takes its class's year and grouping, whoever inserts it.
create or replace function class_students_fill() returns trigger language plpgsql as $$
begin
  select c.school_year, c.grouping_id into new.school_year, new.grouping_id from classes c where c.id = new.class_id;
  return new;
end $$;
drop trigger if exists class_students_fill on class_students;
create trigger class_students_fill before insert or update of class_id on class_students
  for each row execute function class_students_fill();

-- Once: one grouping for the classes that take attendance today, and a row for each year
-- that has classes (Official once begun, Planning if future), each taking attendance by it.
do $$ declare first uuid; begin
  if not exists (select 1 from settings where key = 'classes_lifecycle_v1') then
    if not exists (select 1 from class_groupings) then
      insert into class_groupings (name, position) values ('Homeroom', 0);
    end if;
    select id into first from class_groupings order by position, created_at limit 1;
    insert into school_years (school_year, status, made_official_at, primary_grouping_id)
      select y, case when y <= school_year_of((now() at time zone 'America/Chicago')::date) then 'official' else 'planning' end,
        case when y <= school_year_of((now() at time zone 'America/Chicago')::date) then now() end, first
      from (select distinct school_year as y from classes) years
      on conflict (school_year) do nothing;
    insert into settings (key, value) values ('classes_lifecycle_v1', 'true'::jsonb) on conflict (key) do nothing;
  end if;
end $$;

-- Every run (repairs rows written by older code): a homeroom without a grouping joins its
-- year's attendance grouping, then roster rows take their class's year and grouping. A child
-- found in two classes of one grouping and year (older data) keeps a null grouping on both
-- rows, flagged on the Classes page, rather than failing this migration.
update classes c set grouping_id = y.primary_grouping_id
  from school_years y
  where y.school_year = c.school_year and c.kind = 'homeroom' and c.grouping_id is null and y.primary_grouping_id is not null;
update class_students cs set school_year = c.school_year
  from classes c where c.id = cs.class_id and cs.school_year is distinct from c.school_year;
with placed as (
  select cs.class_id, cs.child_id, c.grouping_id,
    count(*) over (partition by cs.child_id, c.school_year, c.grouping_id) as n
  from class_students cs join classes c on c.id = cs.class_id
)
update class_students cs set grouping_id = p.grouping_id
  from placed p
  where p.class_id = cs.class_id and p.child_id = cs.child_id
    and cs.grouping_id is distinct from p.grouping_id
    and (p.grouping_id is null or p.n = 1);
`;

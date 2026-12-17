/**
 * One notification address per person. Additive: family_people gains a pointer to the one
 * of that person's sign-in emails that gets their notifications. Appended to MIGRATION_SQL.
 *
 * The backfill runs once (guarded by the person_notify_email_v1 marker), so a choice a person
 * or admin makes later is never overwritten:
 *
 * 1. Every sign-in email with no person gets one, the way ensurePeople (people.ts) places them
 *    at run time: an unlabeled email (the primary, or one the account holder added) goes to the
 *    account holder, made once per family if needed; a labeled non-primary email (staff added
 *    it as "another guardian") becomes its own person named by its label. Student logins
 *    (child_id set) are left alone: a student is not a guardian, never a person here, and never
 *    a notification target.
 * 2. Each person's pointer is set to their primary verified email, else their earliest verified
 *    one. A person with no verified email gets their primary, else their earliest added, so the
 *    pointer is never empty while they have an address (sends still skip it until it is
 *    verified; see notify-address.ts).
 */
export const PERSON_NOTIFY_SQL = `
alter table family_people add column if not exists notify_email_id uuid references family_emails(id) on delete set null;
do $$ declare r record; cur_family uuid; holder uuid; pid uuid; begin
  if not exists (select 1 from settings where key = 'person_notify_email_v1') then
    cur_family := null;
    for r in
      select e.id, e.family_id, e.is_primary, btrim(coalesce(e.label, '')) as label
      from family_emails e
      where e.person_id is null and e.child_id is null
      order by e.family_id, e.is_primary desc, e.created_at, e.id
    loop
      if cur_family is distinct from r.family_id then
        cur_family := r.family_id;
        select p.id into holder from family_people p join family_emails h on h.person_id = p.id
          where p.family_id = r.family_id and h.is_primary limit 1;
      end if;
      if not r.is_primary and r.label <> '' then
        pid := gen_random_uuid();
        insert into family_people (id, family_id, name) values (pid, r.family_id, r.label);
      else
        if holder is null then
          holder := gen_random_uuid();
          insert into family_people (id, family_id, name) select holder, f.id, coalesce(f.name, '') from families f where f.id = r.family_id;
        end if;
        pid := holder;
      end if;
      update family_emails set person_id = pid where id = r.id;
    end loop;
    update family_people p set notify_email_id = (
      select e.id from family_emails e
      where e.person_id = p.id and e.child_id is null
      order by (e.verified_at is not null) desc, e.is_primary desc, e.verified_at nulls last, e.created_at, e.id
      limit 1)
    where p.notify_email_id is null;
    insert into settings (key, value) values ('person_notify_email_v1', 'true'::jsonb) on conflict (key) do nothing;
  end if;
end $$;
`;

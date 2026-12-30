// Board on-call rotation and its outbox (a log of every board email and whether it was sent). See board.ts and docs/board-rotation-design.md.
// No imports: schema.ts reads this at load. Additive only: new tables, nothing changed or dropped.
export const BOARD_SCHEMA_SQL = `
create table if not exists board_members (
  id uuid primary key,
  email text not null unique,
  name text not null default '',
  created_at timestamptz not null default now(),
  created_by text not null default ''
);
create table if not exists board_oncall_overrides (
  week_start date primary key,
  member_id uuid not null references board_members(id) on delete cascade,
  set_by text not null default '',
  set_at timestamptz not null default now()
);
create table if not exists board_outbox (
  id uuid primary key,
  created_at timestamptz not null default now(),
  kind text not null,
  dedupe_key text not null unique,
  to_email text not null default '',
  to_name text not null default '',
  subject text not null,
  body_text text not null,
  related_id text not null default '',
  status text not null default 'queued'
);
create index if not exists board_outbox_created on board_outbox (created_at desc);
-- Delivery log (additive). status: queued -> sending -> sent | failed; or skipped / logged (local, preview, kill switch) / preview.
alter table board_outbox add column if not exists error text not null default '';
alter table board_outbox add column if not exists sent_at timestamptz;
alter table board_outbox add column if not exists provider_id text not null default '';
alter table board_outbox add column if not exists claimed_at timestamptz;
alter table board_outbox alter column status set default 'queued';
`;

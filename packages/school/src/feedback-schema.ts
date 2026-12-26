// Feedback people send from the portal's feedback button, with a picture of the page. See feedback.ts and docs/feedback-pipeline.md.
// No imports: schema.ts reads this at load. Additive only: a new table, nothing changed or dropped.
export const FEEDBACK_SCHEMA_SQL = `
create table if not exists portal_feedback (
  id uuid primary key,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new', 'in_progress', 'shipped', 'needs_review', 'wont_fix')),
  message text not null,
  voice_transcript text,
  page_url text not null,
  page_path text not null,
  page_title text not null default '',
  screenshot_data bytea,
  screenshot_mime text not null default '',
  screenshot_bytes integer not null default 0,
  screenshot_status text not null default 'captured' check (screenshot_status in ('captured', 'failed', 'skipped')),
  screenshot_error text not null default '',
  family_id uuid references families(id) on delete set null,
  submitter_email text not null default '',
  submitter_name text not null default '',
  submitter_roles text[] not null default '{}',
  metadata jsonb not null default '{}'::jsonb,
  triage_notes text not null default ''
);
create index if not exists portal_feedback_status_created on portal_feedback (status, created_at desc);
`;

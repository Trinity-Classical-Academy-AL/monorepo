// School documents (handbooks, policies, procedures). See school-docs.ts.
// No imports: schema.ts reads this at load.
// A document has numbered versions (v1, v2, ...), made as often as needed; a version is one
// Markdown body (body_markdown; a heading written with a number is numbered); staff comment on a
// version in threads (a reply has parent_id). Per document: at most one published and one draft
// version. `label` is optional free text (e.g. "2026–27 School Year"); nothing depends on it.
export const SCHOOL_DOCS_SCHEMA_SQL = `
create table if not exists documents (
  id uuid primary key,
  slug text not null unique,
  title text not null,
  description text not null default '',
  audience text not null default 'families' check (audience in ('public', 'families', 'staff')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- "Who can see it" gained Public (Phase 2). Databases made before then have the two-value check
-- under Postgres's default name; widen it once, in place. Additive: no stored value changes, and
-- every existing row ('families' or 'staff') passes the wider check. A no-op once widened.
do $$ begin
  if exists (select 1 from pg_constraint where conname = 'documents_audience_check' and conrelid = 'documents'::regclass
      and pg_get_constraintdef(oid) not like '%public%') then
    alter table documents drop constraint documents_audience_check;
    alter table documents add constraint documents_audience_check check (audience in ('public', 'families', 'staff'));
  end if;
end $$;
create table if not exists document_versions (
  id uuid primary key,
  document_id uuid not null references documents(id) on delete cascade,
  version_number integer not null,
  label text not null default '',
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  created_from_version_id uuid references document_versions(id) on delete set null,
  published_at timestamptz,
  published_by text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (document_id, version_number)
);
create unique index if not exists document_versions_one_published on document_versions (document_id) where status = 'published';
create unique index if not exists document_versions_one_draft on document_versions (document_id) where status = 'draft';
create index if not exists document_versions_document on document_versions (document_id, created_at desc);
-- Whole-document bodies (additive). NULL = not converted yet: docsReady() (school-docs.ts) builds it
-- once from the version's document_sections, which are kept as they were (a backup; nothing else reads them).
alter table document_versions add column if not exists body_markdown text;
-- numbered (every Heading 1 numbered) is retired: docsReady() writes the numbers into the body and
-- sets it false (convertNumberedDocs). Nothing else reads it; new versions are inserted with false.
alter table document_versions add column if not exists numbered boolean not null default true;
create table if not exists document_sections (
  id uuid primary key,
  version_id uuid not null references document_versions(id) on delete cascade,
  slug text not null,
  title text not null,
  sort_order integer not null default 0,
  body_markdown text not null default '',
  updated_at timestamptz not null default now(),
  updated_by text not null default '',
  unique (version_id, slug)
);
create index if not exists document_sections_version on document_sections (version_id, sort_order);
-- A thread is a comment with no parent; replies point at it. Status lives on the thread.
-- quote + quote_occurrence anchor a thread to a passage (the nth match of the quote in the
-- version's rendered text; null = the only match). source/external_id keep imports idempotent.
-- section_id is the old anchor (kept for converted rows; new comments leave it null).
create table if not exists document_comments (
  id uuid primary key,
  section_id uuid references document_sections(id) on delete cascade,
  version_id uuid references document_versions(id) on delete cascade,
  parent_id uuid references document_comments(id) on delete cascade,
  author_name text not null default '',
  author_email text not null default '',
  body text not null,
  quote text not null default '',
  quote_occurrence integer,
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolved_by text not null default '',
  resolved_at timestamptz,
  source text not null default 'portal',
  external_id text,
  created_at timestamptz not null default now()
);
alter table document_comments add column if not exists version_id uuid references document_versions(id) on delete cascade;
alter table document_comments alter column section_id drop not null;
-- edited_at: when its author last edited the body (null = never; the card shows "(edited)").
alter table document_comments add column if not exists edited_at timestamptz;
-- anchor_heading: the nearest heading before a thread's passage when it was made ('' = not worked out
-- yet: docThreads fills it in once, from the quote's place in the body or the old section's title), so a
-- card whose words were edited away can still say where it was and jump there.
alter table document_comments add column if not exists anchor_heading text not null default '';
create index if not exists document_comments_section on document_comments (section_id, created_at);
create index if not exists document_comments_version on document_comments (version_id, created_at);
create index if not exists document_comments_parent on document_comments (parent_id);
create unique index if not exists document_comments_external on document_comments (source, external_id) where external_id is not null;
`;

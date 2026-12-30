# Board on-call rotation and interview-request email

From the Dec 7, 2026 board meeting. Defaults approved by Bryant. Real sending was turned on Dec 8, 2026
(see "Sending" below and docs/board-rotation-review.md): every board email is written to `board_outbox`
(a log admins read at /admin/board/outbox) and sent at most once, only to a board member, only in production.

## Data model (additive, `packages/school/src/board-schema.ts`, applied by the usual `dbReady()` schema hash)
- `board_members` (id, email unique, name, created_at, created_by). Who is on the board. Access stays
  on the person (`family_emails.roles`), so "admin" is the existing Admin role, not a new one.
- `settings['board_rotation']` = `{ order: [member ids], anchor: 'YYYY-MM-DD' (a Monday) }`.
  The first member in `order` is on call the week of `anchor`; each Monday 00:00 America/Chicago
  moves to the next one. Saving a new order sets the anchor to this week's Monday.
- `board_oncall_overrides` (week_start date pk, member_id, set_by, set_at). One-week swap.
- `board_outbox` (id, created_at, kind, dedupe_key unique, to_email, to_name, subject, body_text,
  related_id, status, error, sent_at, provider_id, claimed_at). Kinds: `oncall-interview`, `daily-summary`,
  `board-invite`. Status: `queued` -> `sending` -> `sent` | `failed`; or `skipped` (no one on call, nothing new,
  refused recipient, expired), `logged` (local, preview site, no key, kill switch), `preview` (admin button).
  Columns added with `add column if not exists` (additive).

## Where interview requests enter the portal (all funnel into `inquiries`, contact_type `interview`)
1. **Formaloo** "Request an Interview" (public site, unchanged): Formaloo webhook
   `POST /api/ingest/formaloo` and the 6:30 AM catch-up function `formaloo-catchup` both call
   `syncFormaloo` -> `upsertIncoming` (`incoming/repository.ts`). Hook: after a **new** row is inserted.
2. **Portal form** `/interview` (only linked when `INTERVIEW_FORM=portal`): `createInquiry({source:'interview'})`
   (`inquiries.ts`). Hook: after the insert.
3. Netlify website contact/newsletter forms (`/api/ingest/netlify-forms`) never produce `interview`;
   they and portal `/interested`, tour requests, new portal accounts and the updates list go to the daily summary.
Applications (`applications.ts`) are derived from those inquiries, so they need no hook of their own.

Both hooks call `notifyOnCallSafely(inquiryId)` (never throws; the portal form calls it after the family's
auto-reply step, which stays as it was: INQUIRY_AUTOREPLY is untouched). It skips prior-year rows, families already at
the school, rows Formaloo already marks handled, and rows older than 7 days (an import backfill never
floods the outbox). **Dedupe:** `board_outbox.dedupe_key = 'oncall-interview:<inquiry id>'`
(`insert … on conflict do nothing`), so a webhook retry, the catch-up sync and a double submit make one email.

## Email behavior
- **Interview request** (`board.oncall-interview`): when a new interview request is saved (Formaloo webhook,
  6:30 AM catch-up sync, or portal /interview), one email to the member on call **right now**: family name, what
  they asked for, email and phone, when, `PORTAL_ORIGIN/admin/families?family=<id>`, "Please call them today".
  Nobody on call: recorded `skipped`, nothing sent.
- **Daily summary** (`board.daily-summary`): scheduled function `portal/netlify/functions/board-daily-summary.ts`,
  cron `0 12,13 * * *` (UTC). Netlify cron has no DST, so the handler proceeds only when the America/Chicago hour
  is 7 (`boardSummaryDue`): CST (UTC-6) runs at 13:00 UTC, CDT (UTC-5) at 12:00 UTC; the other run returns
  `outside-schedule`. Once per Central date: outbox key `daily-summary:<YYYY-MM-DD>`. Last 24 hours of interview
  requests, other inquiries, updates-list sign-ups, new portal accounts and tour requests, to the on-call member
  only. Skipped (recorded) when nobody is on call or nothing happened. "Preview today's summary" saves a
  `preview` row that is never sent.
- **Board invite** (`board.invite`): when a super admin adds a board member with "Add as admin". It is the one
  email (grantAccess `notify:false` skips the usual access email); once per address (`board-invite:<email>`).
  Sign-in link is `portalOrigin()`.

## Sending (board.ts `deliverOutbox`, the only function that sends a board email)
- **At most once:** the row is claimed (`update … set status='sending' where status='queued'`) before sending;
  dedupe keys stop a second row. Webhook retries, the catch-up sync, both cron hours and two instances can't
  double-send. A failed or interrupted send is never retried automatically (Resend may have delivered it).
- **Board members only:** the recipient must be one plain address on `board_members`, else the row is
  `skipped` "refused: recipient is not a board member". No family, guardian or inquirer is ever emailed.
- **Where it really sends:** production only (`CONTEXT=production` or `INCOMING_PRODUCTION=yes`, the same marker
  the Formaloo ingest uses), with `RESEND_API_KEY`, through the normal `sendEmail` (Resend + email_log).
  Local dev (`DEV_LOCAL=1`), no key, deploy previews, or the kill switch `BOARD_EMAILS=off` record `logged`.
- **Failures:** a rejected, thrown or >10 s send is recorded `failed` with the error; ingest and forms carry on.
- **Sweep:** each run of the scheduled function sends `queued` rows a crash left behind (5 min to 2 days old;
  older ones are `skipped` as expired) and marks rows stuck in `sending` over 10 minutes `failed`.
- **Rollback:** revert the commits. The tables and columns are additive and harmless if unused; or set
  `BOARD_EMAILS=off` on the portal site to stop sending without a deploy.

## Pages (admin only)
- `/admin/board` Schedule: rotation order (up/down, add/remove), on call now, next up, next 8 weeks,
  one-week override per week.
- `/admin/board/members`: name, email, add as admin, remove admin, remove from board. Adding members and
  changing Admin take a super admin (board members receive families' details; People is super-admin only too).
- `/admin/board/outbox` ("Emails"): every board email (to, subject, body, status, error, sent time) and
  "Preview today's summary".
- Family page and Families sheet: **Contacted** button in Notes & activity adds a note
  "Contacted by <name> on <date>" (family note, or inquiry note when it is still only an inquiry)
  and marks open inquiries contacted. Edit/Delete unchanged.
- Public site: "Family sign in" pill in the header and a sign-in / create-account line in the hero.

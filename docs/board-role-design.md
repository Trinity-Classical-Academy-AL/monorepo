# Board role: design

Status: built locally on `feat/board-role` (Phase A, then the Dec 8 additive-roles changes). Not deployed.

## Why

Board members on the on-call rotation need to see families who reached out, read requests,
leave notes and click Contacted. Until now the only way in was full **Admin**, which also
opens Classes, Calendar, Announcements, Website, Documents, Forms, re-enrollment and more.
**Board** is a narrower role for them.

## The role

- New person role `board` in `PERSON_ROLES` (`packages/school/src/access.ts`), label **Board**.
  Stored like every other role in `family_emails.roles` (a `text[]`). **No schema change.**
- **Roles are additive facets.** A person's access is the union of their roles: Admin + Board
  both apply, so Board on someone who is also Admin changes nothing for them (Admin already covers
  every Board page). Board on a Teacher adds the Board pages on top of Teacher. Board alone never
  opens an Admin-only page. Nothing in this feature removes a role from anyone except
  **Remove from board**, which removes Board only.
- Shared screens (family record, application) stay one screen; each role gets its own access level
  on it (Board: read plus notes and Contacted; Admin: everything).
- Only a super admin can grant it: People is super admin only (unchanged), and
  Board members → **Add as board member** is super admin only.
- `board`-only means `roles` has `board` and not `admin` (`boardOnly()` in
  `portal/src/lib/board-access.ts`). Admins are never limited by these rules.

## Enforcement (server side)

One chokepoint plus a second check in each page that board can use.

1. **Middleware** (`portal/src/middleware.ts`): for a board-only session, every `/admin…` request
   goes through `boardAllows(path, method, action, search)` before any page code runs.
   - The rule table `BOARD_ROUTES` (`portal/src/lib/board-access.ts`) lists **every** file under
     `portal/src/pages/admin`. Default deny: a path that matches no entry is refused.
   - POSTs: the middleware reads the `action` field from a copy of the body. Only actions on the
     route's allowlist get through.
   - `?export` (CSV) is refused for every method.
   - Denied page (GET): a **403** that shows the friendly "You don’t have access" page
     (`/no-access` contents, status 403, not a redirect). Denied POST: plain 403 text.
     `/admin/api/*`: JSON 403.
   - A test walks `portal/src/pages/admin` and fails if any route has no explicit entry.
2. **In the pages**: the families list and family page keep only the allowed handlers for a
   board-only person (`boardActions()`). The schedule page refuses rotation edits unless the person
   is Admin. Board members refuses add, Add Board role and remove unless super admin.

Notes: `family_activity.by` is the author's sign-in email. `mayChangeNote` already lets admins
change any note and everyone else only their own. Board isn't admin, so board members can edit and
delete only their own notes. Unchanged; now tested for Board.

## Route table (board-only person)

Verdicts: **read** = page opens (GET), no POST. **action** = page opens, and only the listed
actions are allowed. **deny** = 403 for GET and POST.

| Route | Verdict | Board may post | Notes |
|---|---|---|---|
| `/admin` (Overview) | deny | — | Has enrollment, attendance and calendar stats |
| `/admin/families` | action | `note`, `note-edit`, `note-delete`, `contacted-note`, `contacted`, `emailed`, `email-account` | List and side sheet. `emailed` / `email-account` are the background “Opened email” marker a family's mailto link posts when clicked (`ContactEmail.astro`; inquiry vs account family); nothing is sent. `?export=1` (CSV) denied for every method. Denied actions include: mark enrolled, children, tours, application status, ClassReach resend, to Hiring |
| `/admin/families/[id]` | action | `note`, `note-edit`, `note-delete`, `contacted-note`, `contacted` (no `emailed`: the marker always posts to `/admin/families`) | Denied: rename, students, guardians, join requests, enroll, children, tours, application status |
| `/admin/families/merge` | deny | — | |
| `/admin/families/remove` | deny | — | |
| `/admin/prospects` | read | — | Old link, redirects to Families |
| `/admin/prospects/[id]` | read | — | Old link, redirects to the family page |
| `/admin/applications` | read | — | Denied: status, enrollment, add/remove child, application notes (one shared field, no author) and the pastoral reference: not rendered for Board at all (server side, not only hidden) |
| `/admin/applications-export` | deny | — | CSV of families' details |
| `/admin/inquiries` | read | — | Incoming, including interview requests. Denied: auto-reply toggle, status |
| `/admin/inquiries-export` | deny | — | CSV |
| `/admin/board` | read | — | On-call schedule, read only. Denied: `order`, `override` (rotation editing is Admin or super admin) |
| `/admin/board/outbox` | read | — | Board email previews, read only. Denied: `summary` (compose a preview) |
| `/admin/board/members` | deny | — | Board-member and role management (add, Add Board role, remove) |
| `/admin/people`, `/admin/people/merge`, `/admin/staff` | deny | — | Already super admin only |
| `/admin/hiring`, `/admin/hiring-file` | deny | — | Already super admin only |
| `/admin/announcements`, `/[id]`, `/[id]/flyer`, `/preview` | deny | — | |
| `/admin/website`, `/admin/website/flyer` | deny | — | |
| `/admin/calendar`, `/calendar/[key]`, `/calendar/rsvps` | deny | — | |
| `/admin/events`, `/admin/event-guests-export` | deny | — | |
| `/admin/tours`, `/admin/tours-export` | deny | — | |
| `/admin/classes` | deny | — | |
| `/admin/classreach` | deny | — | |
| `/admin/documents` | deny | — | |
| `/admin/forms`, `/admin/forms/[id]` | deny | — | |
| `/admin/groups` | deny | — | |
| `/admin/reenrollment` | deny | — | |
| `/admin/api/places` | deny | — | JSON 403 |

Outside `/admin` nothing changes: Teacher (`/staff`), Finance, Developer, Messages and the family
pages keep their own role checks. Board does not open the school inbox.

## Navigation and landing

- Board-only: one sidebar section labelled **Board** with Families, Applications and Board
  (schedule). No Overview, People, Hiring or anything else.
- The Board tabs hide **Board members** for board-only people.
- After sign-in, the landing page comes from the person's **own** access
  (`sessionAccess(familyId, email).roles`, the same roles the middleware uses), through
  `signInLanding()` in `portal/src/lib/landing.ts`, on every path that signs someone in: password
  (`pages/password.astro`), account setup (`pages/setup.astro`), Google
  (`pages/auth/google/callback.ts`) and the dev login. Reset, verify and forgot don't sign anyone in
  (reset links to `/`, where the middleware already uses the same roles). A page that asked for sign-in
  still wins. Result: Board-only lands on `/admin/families`; Admin (with or without Board) on `/admin`;
  a teacher on `/staff`; a student on `/s`; a family on `/g` (enrolled) or `/home`. The household's
  legacy `families.roles` no longer picks the page, so a spouse in a household that carries a legacy
  `admin` lands on their family home instead of a no-access page, and an admin whose household lacks
  the legacy role lands on Admin instead of their family home.
- Buttons board can't use are hidden on the pages they can open (Export CSV, Merge/Remove,
  Mark as enrolled, rename, add child/guardian/student, tours, rotation forms, Preview summary,
  application and inquiry edits). The server refuses them anyway.

## Board members page

- Each row shows the person's roles as chips (Admin, Super admin, Board, Teacher…; “No account” or
  “No access” when there are none). Board is green.
- **Add as board member** (super admin only): adds them to the board list and **adds** Board to
  their access. An existing account keeps everything it has (Admin, Super admin, Teacher, Finance…).
  A new person gets a portal account with Board only. The board invite goes through the existing board
  outbox, once per address (dedupe key `board-invite:<email>`, the same key the earlier flow used, so
  anyone already invited gets nothing new); local mode logs it, never sends. Wording: subject
  “You’re on the TCA portal as a board member”, body says they have Board access.
- **Add Board role** (super admin only), on each row whose person has an account but no Board:
  adds Board to all of their sign-in emails, nothing removed, no email, idempotent (a second click,
  or a stale page, changes nothing). Members without an account show “No account” and no button
  (add them with Add as board member, which makes the account and sends the invite).
- **Add Board role to everyone on the list** (super admin only, shown while anyone with an account
  lacks Board): the same, for every member at once. Additive, idempotent, no email, no accounts made.
- There is no switch: nothing on this page takes Admin (or anything but Board) away. Admin is managed
  on People.
- **Remove from board** is super admin only (before, any admin could). It removes the Board role
  (not Admin or anything else), unless the person is still on the list under another of their sign-in
  emails. Other roles keep their order.
- A student's own sign-in email can't be added as a board member (it could never get access).
- Adding Board changes `family_emails.roles` only: the `board_members` row, rotation order, swaps
  and who is on call are untouched, and board emails keep going to them (sends key on
  `board_members`, not on roles).
- Rotation editing (`/admin/board` order and swaps): Admin or super admin. Refused for Board.

## Emails

Unchanged: on-call, interview-request and daily-summary emails go only to `board_members`
addresses (the send function refuses anything else). A Board-role person on the board list
gets them as before. No family emails.

## Dev

- Dev roles menu gets **board** (`board@example.com`, “Avery Lane”, fake). Seeded only by the dev
  seed (`scripts/dev/seed-rich.mjs`) and `scripts/dev/seed-board.mjs`, both local-only guarded.
  Signs in to `/admin/families` (the dev login uses the same `signInLanding()` as real sign-in).

## Prod migration

Nothing changes automatically. No schema change, no data migration, no startup backfill. Everyone
keeps exactly the access they have; nobody is switched or downgraded. Board members who are admins
today keep Admin, and get Board added when a super admin clicks **Add Board role** (one row) or
**Add Board role to everyone on the list** on `/admin/board/members`. No email is sent by either.

For an admin, Board changes nothing they can see or do (Admin already covers it); it records that
they are on the board, so if Admin is ever removed on People they keep Board's access.

Rollback: per person, People → their row → turn Board off (Admin and anything else stay). Whole
feature: revert the deploy; the extra `board` value in `family_emails.roles` is ignored by the old
code (it isn't in the old `PERSON_ROLES`), so admins lose nothing. Only someone added as a brand-new
Board-only member after deploy would have no staff access on the old code (grant Admin on People if
they need in before a redeploy). No data to undo.

# Board role: review (Engineer / QA / Skeptic / Cost)

Scope: the `feat/board-role` diff, focused on privilege escalation by a Board-only session.
Method: read the diff; an independent security pass that had only the code, not my
conclusions; live HTTP probes against a test portal on a disposable database
(`tests/e2e/board-role.request.mjs`).

## Found and fixed (tests written first, failed, then passed)

1. **CSV export through a POST (Medium, fixed).** `boardAllows` checked `?export` only for
   GET and HEAD. A Board user could `POST /admin/families?export=1` with `action=note`. The note
   action failed (empty note) or the CSRF check failed, and the page then fell through to
   `exportResponse()`, which returned every family's name, emails, phone and children as CSV.
   Fix: `?export` is refused for every method, and `families.astro` exports only on a plain GET
   for non-Board users. Tests: unit (`boardAllows` POST and HEAD with export) and HTTP (both
   requests now get 403).
2. **Allowed Board pages hit the old Admin redirect (found by the HTTP test, fixed).** The first
   version let Board requests through `boardAllows` but then redirected them at the existing
   `!adminSession` gate. Now the gate skips Board only for `/admin` and `/admin/…`.
3. **`/adminX` hardening (Low, fixed).** The Board exception to the Admin gate applies only to
   `path === '/admin' || path.startsWith('/admin/')`, so a future `/adminfoo` route can't slip
   through.
4. **Remove from board had no super admin check (pre-existing, fixed).** Any admin could
   remove board members. Now super admin only (`removeBoardMember({ superAdmin })`), and the
   Board role is removed with them.
5. **Every sidebar item highlighted on the 403 page (pre-existing UI bug, fixed).**
   `portal-shell.ts` matched an empty `current` against an empty `data-match`.

## Checked, not exploitable

- **Path tricks:** `%70eople`, `//`, `/./`, `/../`, trailing slashes and case. Astro normalises
  the path before middleware runs; an encoded `%2F` matches no rule and is refused (default deny).
  `/ADMIN/…` returns 404.
- **Methods and bodies:** PUT, DELETE and OPTIONS are refused. Multipart and urlencoded bodies are
  read the same way, and a body that can't be parsed means no action, which is refused. With
  duplicate `action` fields, the middleware and `runActions` both take the first.
  `runActions` dispatches only on the body's `action` (no fallback on the Board pages), and the
  handlers are cut down again with `boardActions()`.
- **Notes:** edit and delete look the note up by id plus its family or inquiry, and require
  author == session email unless the user is Admin (`mayChangeNote`). A forged `parent` or
  `source` doesn't help. Tested over HTTP with two Board users.
- **Role grants:** People is super admin only (middleware, unchanged). Add, Add Board role (one or
  all) and Remove on Board members check `superAdmin === true` inside `@tca/school`, not only in the
  page; `superAdmin` comes from the server-side session roles, never the request. An admin who isn't
  a super admin gets "Only a super admin…" (tested over HTTP and in the unit tests, including
  truthy non-boolean flags).
- **Outside `/admin`:** nothing checks `'board'`. `/staff`, `/finance`, `/developer`, messages,
  `/api/badges` and documents gate on their own roles. Board adds none of them.
- **Emails:** unchanged. The board send path still refuses any address that isn't on the board
  list, and local mode only logs. In tests, `email_log` doesn't change and the invite is logged,
  not sent.

## Left as is (noted)

- `GET /admin/families/<junk id>` (for example `..%2fpeople`) returns a 500 for anyone who can
  open the family page. It leaks nothing and was there before this change.

## Dec 8 round: additive roles (Bryant's design changes)

Changes reviewed: Switch to Board removed (button, page action, `switchBoardMemberToBoard`, tests,
docs); Add as board member and the new Add Board role / Add Board role to everyone only ever add;
role chips on Board members; sign-in landing from the person's own access (`signInLanding()` in
password, setup, Google and the dev login); Board may post the mailto "emailed" marker on
`/admin/families` only. Method: tests first for each change (seen failing, then passing); an
independent reviewer that had only the code and the requirements; HTTP probes against a test portal
on a disposable database (`tests/e2e/board-role.request.mjs`, 10 tests).

### Engineer

- No switch exists anywhere: a posted `action=switch` (super admin, admin or Board) changes nothing
  (Board: 403; others: no handler). Tested over HTTP.
- `addBoardRole` appends `board` only where it is missing (`array_append … where not ('board' =
  any(roles))`), on every sign-in email of the person, never on a student's own sign-in row.
  Concurrent clicks are safe: Postgres rechecks the `where` on the locked row. Idempotent (tested).
- `boardActions()` is now per route (it reads `BOARD_ROUTES`), so the families list keeps the
  emailed marker while the family page and Applications keep only what their rule lists (unknown
  route: nothing).

### QA (regressions)

- Sign-in landing, tested over real password sign-in and account setup, plus a DB test of
  `signInLanding()`: Board-only on Families (even when the household carries a legacy `admin`);
  Admin, Admin + Board and Super admin + Board on Admin; Teacher on Teacher; family at home; enrolled
  family on `/g`; a remembered page still wins. People whose household roles differ from their own:
  an admin whose household lacks the legacy role now lands on Admin (before: family home), and a
  spouse in a household with legacy `admin` but no access of their own lands at home (before: Admin,
  which the middleware then sent to no-access). Both now match what the middleware already did for
  `/`. Google can't be driven locally; it is covered by the source test and calls the same helper.
  The old landing code fails both HTTP landing tests (checked by swapping the old pages back in).
- Existing board members who are admins keep Admin and every Admin page after Board is added
  (HTTP: `/admin`, `/admin/announcements` still 200).

### Skeptic (found and fixed, tests first)

1. **Application staff notes and the pastoral reference were in Board's HTML (Major, fixed).**
   Phase A hid every form on Applications with CSS for Board, but the "Interview notes" textarea
   (and the reference, with the pastor's email and phone and "what they said") was still rendered
   into the page, so a board member could read it with View Source. Now neither section is rendered
   for Board and the reference isn't loaded. HTTP test: the admin's page contains both, Board's page
   (every tab) contains neither.
2. **Removing one of two board entries of the same person took Board from both (Minor, fixed).**
   Remove now keeps Board while another of their emails is still on the list.
3. **A student's own sign-in could be added as a board member (Minor, fixed).** It got the invite and
   a `board` role it could never use (student sign-ins only open their own pages), and the list showed
   it as having an account. Now refused before anything is written; the list ignores student rows.
4. **Role order (Nit, fixed).** Remove uses `array_remove`, keeping the other roles' order.
5. Toast hardening: the "Board role added for N people" toast only shows digits from the URL.

### Cost

- One extra query per sign-in (`sessionAccess`, the same one the middleware runs on every request).
- Add Board role to everyone: one small update per board member (six in prod). No email, no account.
- No schema change, no startup code, no backfill.

### Noted, left as is (by design or pre-existing)

- Turning Board off on People removes the role but leaves them on the board list (and the rotation
  and its emails). People is the super admin's full access editor; Board members is where the list is
  managed. Intended.
- The emailed marker on an account family creates its "portal-account" inquiry (if missing) and logs
  "Opened email" on it, as it does for admins; it doesn't mark them Contacted. Board was given exactly this action; nothing is sent.
- Dev login only: it looks the family up by `families.email`, so a dev account whose family was merged
  would land at home. Dev only; real sign-in resolves merges.
- The meeting dev server (3510) currently fails to hydrate the password field (duplicate React from its
  Vite cache, "Invalid hook call"); the same code hydrates on a fresh server. Not caused by this change.

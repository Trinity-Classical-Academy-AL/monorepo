# Board emails: confidence review (Dec 8, 2026)

This review covers turning on real sending for the board on-call rotation (see board-rotation-design.md).
It looked through four lenses: Engineer, QA, Skeptic and Cost.

Round 1 had two parts: our own pass, and a separate read-only reviewer who was given the code but not our conclusions.
Every blocker or major finding got a failing test first, then a fix.
Round 2 re-read the final diff. Mutation checks confirm the tests catch a removed guard: dropping the board-member check, the claim, the local-mode block, or the 7 AM hour check each makes tests fail.

## Findings

| # | Lens | Severity | Where | Finding | Outcome |
|---|------|----------|-------|---------|---------|
| 1 | Skeptic | major | `portal/src/pages/admin/board/members.astro`, `board.ts addBoardMember` | Any admin could give Admin access by adding a board member, which is privilege escalation: People is super-admin only. Any admin could also add any address to `board_members`, the list that receives families' details. | Fixed. Adding board members and granting or removing Admin now require super_admin, checked on the server. The UI hides those controls from other admins. Test added. |
| 2 | Engineer | major | `board.ts saveOutbox`/`deliverOutbox` | A crash between saving and sending left the row `queued`, so the email was lost. A crash mid-send left it `sending`. Nothing ever noticed either case. | Fixed. `sweepBoardOutbox` runs on every scheduled invocation. It sends queued rows that are 5 minutes to 2 days old; the claim still guarantees at most one send. It marks rows stuck in `sending` for over 10 minutes as `failed` and never resends them. Test added. |
| 3 | Engineer | major | `board.ts deliverOutbox`, `inquiries.ts` | Resend had no timeout. A hung send could stall the portal interview form or the ingest. | Fixed. A send that takes over 10 seconds is recorded as `failed`. The board hook now runs after the family auto-reply step, whose behavior is unchanged. Test added. |
| 4 | QA | major | `board.ts deliverOutbox` | `return finish(...)` had no `await`, so a database error while recording the result escaped a function that is documented as "never throws". | Fixed with `return await`. A failure to record `sent` leaves the row in `sending` and never marks it `failed`. Test added (a check constraint injects the failure). |
| 5 | QA | minor | `tests/board-email.test.mjs` | The portal-origin assertion could never fail. | Fixed. The test sets `PORTAL_ORIGIN` and checks every link in all three emails. |
| 6 | QA | minor | `tests/board-email.test.mjs` | The database test rewrites the live rotation while it runs. | Fixed. The test is skipped unless `DATABASE_URL` points at this machine. Cleanup also removes the invite's Admin role. |
| 7 | Skeptic | minor | `board.ts boardSendBlocked` | The kill switch only matched `off` exactly. | Fixed. It now also accepts `off`, `false`, `0` and `no`, in any case and with surrounding spaces. |
| 8 | Engineer | minor | `board-daily-summary.ts` | Errors were swallowed without a log line. | Fixed with `console.error`. |
| 9 | Skeptic | minor | `boardSendBlocked` | Sending in production depends on `INCOMING_PRODUCTION=yes` or `CONTEXT=production` on the portal site. If neither is set, every email is recorded as `logged` and the key is used up. | Fail-safe; left as is. **Check this before launch.** |
| 10 | Engineer | minor | `composeBoardDailySummary` | The window is the 24 hours before the run. On the two DST-change days, the run moves by an hour, so the window gains or loses an hour. | Accepted. |
| 11 | Engineer | minor | `resendIdFor` | The provider id is read back from email_log by matching recipient and subject. When two emails share both, it could pick the wrong id. | Accepted. The id is used for display only. `sendEmail`'s return shape stays unchanged. |
| 12 | QA | minor | `board-invite:<email>` key | A failed invite cannot be resent from the UI. | Accepted. The failure shows on the Emails page. |
| 13 | Cost | minor | all | Volume is one email per interview request, at most one summary a day, and two function runs a day. Each send waits at most 10 seconds inside ingest. Each sweep handles at most 10 rows. | No action. |

The remaining checks found no problems:

- **Double send:** an atomic claim plus unique dedupe keys. Tests cover a double submit, a webhook retry and catch-up sync, three racing senders, both cron hours, and a re-added member.
- **Family recipients:** the single send function refuses anything that is not one plain `board_members` address. That includes lists and display-name forms. `INQUIRY_AUTOREPLY` is untouched.
- **Local-mode leakage:** `DEV_LOCAL`, a missing key, a preview site and the kill switch all record `logged` and never call Resend.
- **Daylight saving time (DST):** the 7 AM check is tested for CST, CDT and both 2027 transition days.
- **Migrations:** additive only (`create table if not exists`, `add column if not exists`).
- **Ingest failure isolation:** tested for rejected, thrown and hung sends.
- **Admin pages:** middleware already gates `/admin/*`.
- **Client-supplied IDs:** the server validates them (uuid check, existence check, filtering to known members).
- **XSS:** emails are text only, and the Emails page uses escaped Astro output with no `set:html`.
- **Rollback:** revert the commits; unused tables are harmless. Setting `BOARD_EMAILS=off` stops sending without a deploy.

## Verdict

Ship. There are no open blockers or majors. Before or right after deploy:

- Confirm `INCOMING_PRODUCTION=yes` (production context) and `RESEND_API_KEY` are set on the portal site.
- Confirm the rotation is set at /admin/board.
- Watch /admin/board/outbox for `logged` rows in production.

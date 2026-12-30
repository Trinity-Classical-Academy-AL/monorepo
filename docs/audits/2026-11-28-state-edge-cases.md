# State and side-effect edge cases (audit, 2026-11-28)

Trigger: a requested tour the family had already cancelled still showed **Cancel tour**, with "We email the family that it's cancelled". The server would not actually email (it only emails active bookings), but the screen offered a dead action, promised an email that wouldn't happen, and the empty private time stayed on the calendar.

Every finding below was checked against the code (file:line as of `54df674`). All of them are fixed in `release/2026-11-28-state-guards`; see **How each was fixed** at the end. Tests: `tests/state-guards.test.mjs`.

## Categories

1. **State-blind actions.** An action is offered (or accepted by the server) without checking the record's current state: already cancelled, already sent, withdrawn, merged.
2. **Copy that doesn't match the outcome.** Confirm text promises (or denies) an email or effect that the server decides conditionally.
3. **Time-blind actions.** Acting on something already in the past still emails people as if it were upcoming.
4. **Repeat side effects.** Re-saving, re-clicking, or moving a status back and forth sends the same email again.
5. **Leftovers after a change.** A parent record changes (declined, withdrawn, cancelled) but dependent records (bookings, forms, enrollments, private times) stay live.
6. **Silent changes.** Something a family already committed to (a booked time, an RSVPed event) changes and nobody is told.
7. **Wrong audience.** An email reaches people who can't see the thing, or reaches the same household twice.
8. **Limits not enforced.** The UI collects a limit the server never checks.

## Findings

Severity: **H** emails the wrong people, mass-emails, or leaks; **M** wrong email or wrong state for one family; **L** confusing UI or copy.

### H: fix first

| # | Cat | What happens | Where |
| --- | --- | --- | --- |
| D1 | 7 | "Email families" on a document emails **every guardian**, even when the document is for one family or one grade. Leaks titles like "Smith tuition agreement". Also includes merged-away households (duplicates). | `packages/school/src/docs-forms.ts:165` (`emailDocument`) |
| AN1 | 1, 4 | The server doesn't check an announcement's state. A stale tab (still showing the draft) can **Publish again and re-email every family**, and **Save draft** on a sent announcement turns it back into a draft. | `packages/school/src/portal-admin.ts` `saveAnnouncement`; `portal/src/pages/admin/announcements/[id].astro` (buttons hidden only in the UI) |
| E1 | 3 | Deleting a **past** one-off event emails every family who RSVPed that it's "cancelled". | `packages/school/src/data.ts:951` (`deleteEvent`); calendar `delete-event` |
| T7 | 3 | Deleting or skipping a **past** tour or interview time emails booked families that the school cancelled it. | `tours/slots.ts` `deleteTourSlot`, `schedule-series.ts` `skipSeriesDate` → `notifyCancelledTours` |

### M

| # | Cat | What happens | Where |
| --- | --- | --- | --- |
| T1 | 1, 2, 5 | (The trigger.) After a family cancels a requested tour, its private time stays on the calendar as "Tour: requested time" with **Cancel tour** and an email promise. Same after staff cancel a private booking. The private time exists only for that family; it should go with the booking. | `tours/holds.ts` `cancelTourHold`, `staffCancelHold`; `DeleteItem.astro:28` |
| T11 | 1, 3 | Families see past tour bookings as "Booked" with **Cancel**; cancelling emails them and staff about a tour that already happened. A proposed time that has passed still shows **Accept**, which books a past time. | `TourBooking.astro:48`, `tours/family.ts` (holds not filtered by date), `requests.ts` `acceptProposedHold` |
| T2 | 3 | Staff can confirm or propose a requested-tour time in the past; the family is emailed it. | `tours/requests.ts` `replyToTourRequest` |
| S1 | 6 | Editing a **booked** one-off tour/interview time's date or time moves the family's booking silently. Their confirmation email still has the old time. (Series edits keep booked dates, so only one-offs.) | `tours/slots.ts` `updateTourSlot` |
| S2 | 6 | Editing an event's date, time, or place after families RSVPed tells nobody. | `calendar.ts` `saveCalendarEvent` / `upsertEvent` |
| E2 | 4 | Changing an RSVP's head count re-sends "You're RSVPed" and emails staff "New RSVP" each time. | `data.ts:993` `setRsvp` |
| E4 | 8 | The event **Limit** is never enforced; families can RSVP past it. | `guest-rsvps.ts` `saveAccountRsvp` |
| A2 | 4 | Setting a child to Enrolled (or Waitlisted) again re-sends the email. | `applications.ts:408` `setChildEnrollment` |
| A5 | 5 | Marking an application Not approved / Withdrawn leaves the family's interview booking active (the time stays taken). | `applications.ts` `setApplicationStatus` |
| A3 | 5 | Withdrawing a child or the application leaves the enrollment agreement form open; signing it later **enrolls the child anyway**. | `applications.ts` `setChildEnrollment`, `agreementSigned` (no status check) |
| H1 | 1 | Staff can move a **withdrawn** teacher candidate to Full application / Video lesson, which emails them. | `hiring.ts:160` `setApplicantStage` |
| W1 | 2 | A family cancelling an **interview** gets the tour-cancelled email ("your tour"). | `tours/holds.ts` `cancelTourHold` |

### L

| # | Cat | What happens | Where |
| --- | --- | --- | --- |
| A1 | 4 | Moving an application backward and forward (Approved → Interview → Approved) re-sends that stage's email. Same for hiring stages and Hired (re-sends access email). | `setApplicationStatus`, `setApplicantStage`, `access.ts` `grantAccess` |
| C1 | 4 | Attendance absent → present → absent on the same day re-emails "absent"; a missing assignment toggled off and on re-emails. A mistaken mark emails right away with no correction note. | `classroom.ts` `saveAttendance`, score save |
| R1 | 2 | Re-opening re-enrollment says "N families get an email", but only families with new rows are emailed. | `admin/reenrollment.astro:104` |
| E5 | 7 | Event-cancelled emails go to the family's sign-in email, not their routed inbox, and skip legacy guest RSVPs. | `data.ts:951` |
| AC1 | 4 | Adding someone on People with roles they already have re-sends "access granted". | `access.ts:190` |
| T12 | 1 | Booking a new tour after a past one *moves* the old booking record instead of keeping it (history lost). | `scheduling/reserve.ts` (current hold not filtered by date) |

## Rules going forward

- **Decide on the server, from current state.** Every action re-reads the row and refuses or no-ops when it's already in the target or a terminal state. Hidden buttons are not a guard.
- **Email on a transition, not on a save.** Send only when the state actually changes into the one that warrants it (`before !== after`), and record that it was sent when a flip-flop would re-send.
- **Past is read-only for families, quiet for staff.** No family actions on past items; staff changes to past items never email.
- **Confirm copy comes from the same decision as the send.** Say "We email N families" only when N > 0, computed the same way the server will.
- **Cascade on close.** Declining, withdrawing, or cancelling releases what hung off it (bookings, open forms, private times).
- **Tell people when what they committed to changes** (time, date, place), or block the change.
- **Recipients match visibility.** Whoever can't see it doesn't get emailed about it; merged households are excluded.

## How each was fixed

| # | Fix |
| --- | --- |
| D1 | `documentRecipients` uses the same audience rule as `seesDoc` (everyone / that family / families with a student in that grade) and leaves out merged households. |
| AN1 | `saveAnnouncement` locks the stored row and decides from it: a sent announcement stays sent, emails at most once, and a deleted one isn't recreated. |
| E1, E5 | `deleteEvent` emails only when the event hasn't ended, to the routed "Tours and events" inbox, and includes legacy guest RSVPs (once per address). |
| T7 | `notifyCancelledTours` skips times that have started and returns how many it emailed (the `notified` counts use it). |
| T1 | A requested (private) time with no active booking leaves the calendar. |
| T11 | `cancelTourHold` refuses a time that has started; family views mark past holds `past` (no Cancel, no Accept); the pages say when a cancel was refused. |
| T2 | Staff can't confirm or propose a time that has passed; accepting a passed proposal is refused. |
| T12 | `reserve` refuses started times (same day too) and only moves a current booking that is still upcoming. |
| S1 | Changing a booked one-off time's date, time or place emails the families on it (`tour.changed` / `interview.changed`). |
| S2 | Changing an upcoming event's date, time or place emails its RSVPs (`event.changed`); title edits and past events don't. Series edits too. |
| E2 | A new RSVP confirms; a new head count only notifies staff ("RSVP changed"). |
| E4 | The event Limit is enforced in the write (event row locked; lowering always works). |
| A2 | Setting a child's enrollment to the status it already has is a no-op. |
| A5 | Not approved / Withdrawn quietly cancels the family's upcoming interview booking. |
| A3 | Forms for a closed application, and agreements whose enrollment isn't pending, are hidden and refuse submission; signing enrolls only a pending enrollment. |
| A1 | Same stage again is a no-op; `emailed_stages` (backfilled once) keeps each stage email to one per application. |
| H1 | A withdrawn candidate can't be moved to an emailing stage directly; each hiring stage email goes once (checked against the email log notes). |
| AC1 | `grantAccess` announces only roles the person didn't already have. |
| C1 | An absence and a missing assignment each email once (`absent_emailed`, `missing_emailed`); undoing a same-day absence that was emailed sends a correction (`attendance.corrected`). |
| W1 | A family cancelling an interview gets `interview.cancelled`; a school-cancelled interview gets `interview.school-cancelled`. |
| R1 | The open confirm counts only families who will actually be asked. |
| Copy | Calendar delete confirms say who is emailed from the same rule as the server: past or empty items say no one is. |

# Staff access

Staff do not sign in on the public website. Staff admin lives inside the portal at `portal.trinityclassical.academy/admin` (`portal/src/pages/admin/`). Staff sign in to the portal like everyone else, and the portal middleware allows `/admin` for people with the admin role (board members get a limited set of pages).

The earlier standalone admin app (`admin.trinityclassical.academy`, which checked the shared `TCA_ADMIN_TOKEN` staff key and set the `tca_admin_session` cookie) has been removed. Its staff-key session helpers are still in `packages/school/src/session.ts` and `src/lib/admissions/auth.ts`, but no deployed site issues that cookie.

The public site and the portal both use the shared package `@tca/school` and one Postgres database. There is no separate API service. See `docs/architecture.md`.

Families sign in on `app.trinityclassical.academy` with email and password. That session is a different cookie and does not accept the staff key.

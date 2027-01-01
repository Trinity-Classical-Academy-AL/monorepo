# Moving from Netlify to Railway

Production is on Netlify until the cutover below. The code runs on both: Netlify builds are unchanged, and everything Railway needs sits beside them.

## Before you set up services: Railway config files

Railway has deprecated Config as Code (`railway.json`). Its docs say new services cannot opt in, and that files on existing services stop being read on **2027-01-01**. Its Websites docs do not mention them at all.

So treat `railway/*.json` as the written record of each service's settings, and type those settings into the service in the Railway dashboard. If a service in your project still offers a config file path, you can point it at the file until the cutoff. The replacement, Infrastructure as Code (`.railway/railway.ts`), did not document a cron option when this was written (December 2026).

## Target setup

One Railway project, all services from this repository, root directory `/`.

| Service | Settings | What it runs |
| --- | --- | --- |
| Website | `railway/website.json` | Static files behind a small Node server. Build `npm run build`, start `node railway/website/serve.mjs`, health check `/health`. |
| Portal | `railway/portal.json` | Astro on Node. Build `npm run build:node --workspace=portal`, start `npm run start --workspace=portal`, health check `/health`. |
| Board summary | `railway/cron-board-summary.json` | `0 12,13 * * *` |
| ClassReach sync | `railway/cron-classreach.json` | `17 * * * *` |
| Formaloo catch-up | `railway/cron-formaloo.json` | `30 11,12 * * *` |
| Incoming digest | `railway/cron-incoming-digest.json` | `0 12,13 * * 1-5` |
| Database backup | `railway/cron-pg-backup.json` | `0 8 * * *`, built from `railway/pg-backup.Dockerfile` |
| Storage Bucket | | Flyers and documents (`flyer/…`, `doc/…`) and backups (`backups/pg/…`) |
| Postgres | | Railway Postgres, or keep Neon. Only `DATABASE_URL` changes. |

Cron schedules are UTC. The jobs that belong to a Central time run at both possible UTC hours and skip the wrong one. Railway can start a job a few minutes late, so the digest and catch-up scripts judge the scheduled minute, not the actual one. Railway skips a run while the previous one is still going, so every script closes the database and exits.

The backup uses its own Dockerfile because `pg_dump` refuses a server newer than itself. It installs version 18. If the database is upgraded past that, raise the number in the Dockerfile.

## Environment variables

Names only. Values are in Netlify today.

**Website** (read at build time)

- `PUBLIC_API_ORIGIN`: `https://portal.trinityclassical.academy`
- `PUBLIC_POSTHOG_PROJECT_TOKEN`, `PUBLIC_POSTHOG_HOST` (in `netlify.toml` today)
- `PUBLIC_PREVIEW_STATES`: `true` on preview environments only

**Portal**

- `HOST` = `0.0.0.0`. Railway sets `PORT`.
- `DATABASE_URL`, and optionally `DB_POOL_MAX` (default 1; try 5 for a long-running server)
- `FAMILY_SESSION_SECRET`: required, or the portal refuses to run. Use the Netlify value to keep people signed in.
- `INCOMING_PRODUCTION` = `yes`, **production environment only**. Without it, contact and newsletter messages are accepted but not saved, and board email is not sent. The log line is `public_form_not_saved`.
- `PORTAL_ORIGIN`, `PUBLIC_SITE_URL`. `PORTAL_ORIGIN` is also read at build time: Astro trusts the proxy's host headers only for that host, `portal.trinityclassical.academy` and Railway's own `RAILWAY_PUBLIC_DOMAIN`. On any other domain, forms are refused as cross-site.
- `PUBLIC_API_ALLOWED_ORIGINS`: optional, comma-separated. Extra website addresses that may call the API, such as the website's Railway domain while testing.
- Bucket: `BUCKET`, `ENDPOINT`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`. Set `S3_FORCE_PATH_STYLE` = `true` only if the bucket's Credentials tab says to use path-style addresses.
- Email: `RESEND_API_KEY`, `EMAIL_FROM`, `STAFF_NOTIFY_EMAIL`, `INQUIRY_AUTOREPLY`, `BOARD_EMAILS`
- `FEEDBACK_NOTIFY_EMAIL`: optional, who hears about new portal feedback. **Set it on staging**, or its feedback goes to the production default inbox.
- `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`: the bot check on the public forms. Set both or neither; with only one, those forms are refused. The Cloudflare widget must list the hostname the portal is opened on, so add the Railway domain or leave both blank there.
- `PORTAL_ADMIN_EMAILS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_PLACES_API_KEY`
- `FORMALOO_API_KEY`, `FORMALOO_API_SECRET`, `FORMALOO_WEBHOOK_TOKEN`, `CLASSREACH_INGEST_TOKEN`
- `SCHOOL_NOTIFY_WEBHOOK_URL`, `SCHOOL_NOTIFY_WEBHOOK_TOKEN`: optional

**Cron services**

- All: `DATABASE_URL`
- Board summary and incoming digest: `INCOMING_PRODUCTION`, the email variables, `PORTAL_ORIGIN`. Digest off switch: `INCOMING_DIGEST` = `off`.
- Formaloo catch-up: `INCOMING_PRODUCTION`, `FORMALOO_API_KEY`, `FORMALOO_API_SECRET`, the email variables
- ClassReach sync: leave `CLASSREACH_SYNC_ENABLED` unset while the NucBox does the pull ([classreach-runner.md](classreach-runner.md)). To move the pull here, set it to `true` with `CLASSREACH_USERNAME` and `CLASSREACH_PASSWORD`, plus the email variables.
- Backup: the bucket variables, and optionally `BACKUP_RETENTION_DAYS` (default 30, `0` keeps everything). On Neon, give this service the direct connection string, not the `-pooler` one.

## Decisions

- **Website API and forms.** The website stays fully static. With `PUBLIC_API_ORIGIN` set at build time, its scripts call the portal's `/api/public/*`, and the contact and newsletter forms post JSON to `/api/public/forms`. Unset, everything behaves as it does on Netlify. The portal answers only listed origins. The forms need JavaScript once they leave Netlify Forms.
- **`/api/curriculum` is not ported.** Nothing calls it. `netlify/functions/curriculum-content.ts` is deleted at cutover.
- **The database is provider-neutral.** TLS is off for local addresses, `*.railway.internal` and `sslmode=disable`, and required everywhere else.
- **Apex DNS is an operations task.** GoDaddy cannot point a bare domain at a hostname (no CNAME flattening or ALIAS). Before cutover, either move DNS hosting to Cloudflare or make `www` the primary address.

## Differences to know about

- The Node server sends files from `portal/public` (`/css`, `/assets`) with `max-age=0`, so browsers recheck them on each load. `/_astro` files are still cached for a year. Those static files also lack the `X-Robots-Tag` header; pages have it.
- **The website runs `railway/website/serve.mjs`, not Railway's static hosting.** Railpack would serve an Astro site with Caddy, which ignores `_redirects` and answers unknown paths with the homepage and a 200. It leaves Caddy out when it finds a start command on the service or a `start` script in the root `package.json`; both are set. `RAILPACK_SPA_OUTPUT_DIR` must stay unset, because it forces Caddy back on. The server answers as Netlify does: redirects with their query strings, `/contact` to `/contact/`, and `404.html` with a 404. It refuses to start on a `_redirects` rule it cannot apply (wildcards, rewrites).
- Netlify sends `www` to the bare domain and adds `Strict-Transport-Security: max-age=31536000` by itself; neither is in `netlify.toml`. `serve.mjs` does both: requests for `www.trinityclassical.academy` get a 301 to `https://trinityclassical.academy` with the same path and query, and every response carries the header. Other hosts are served normally. If `www` becomes the primary address (see the apex decision above), reverse this redirect first, or visitors will loop.
- The website server applies only the first `_headers` rule that matches, so `railway/website/_headers` repeats the security headers in every block. Netlify would read `_redirects` and `_headers` too, so `astro.config.mjs` copies them into `dist` only when a Railway variable is set and `NETLIFY` is not.
- If the Netlify Forms dashboard emails someone on each submission, that stops at cutover. Messages appear in Families and in the weekday digest.
- Per-IP limits use Railway's `X-Real-IP`, trusted only when `RAILWAY_ENVIRONMENT` is set. Railway gives no visitor country, so everyone gets the standard email limits, not the lower ones for visitors abroad.

## Cutover

1. Create the services, bucket and variables above. Check `/health` on the portal's Railway domain.
2. Add the website's Railway domain to `PUBLIC_API_ALLOWED_ORIGINS` and test the banner, a tour request, and both forms.
3. Check the redirects on the Railway website, above all `/our-philosophy`, which redirects to its own trailing-slash address and must not loop, and `/tuition-&-fee-policy`.
4. Run the backup job once and restore the file into a scratch database.
5. Lower DNS TTLs. Settle the apex question above.
6. Copy every `flyer/` and `doc/` object from the website's Netlify Blobs store (`admissions`) into the bucket under the same keys. Metadata: `name` (URI-encoded) and `contenttype`. There is no script for this yet. **Until it is done, existing flyers and documents are missing on Railway.**
7. Pause staff uploads and edits. Copy the database if it is moving. Copy any new files.
8. Turn off the Netlify scheduled functions: set `NETLIFY_SCHEDULED_OFF` = `1` on the portal's Netlify site and redeploy it, so each one logs that it was skipped and does nothing. Then turn on the Railway cron services, which ignore this variable. Both running at once can send duplicate email if the databases differ.
9. Point `portal` at Railway, then the website. Update the Google OAuth redirect address and Formaloo webhook only if the portal's address changes.
10. Check sign-in, Google sign-in, a document, an upload, a form and the next morning's digest.

To go back, point DNS at Netlify again. Anything saved to a new database or the bucket in the meantime has to be copied back.

## Delete after cutover

- `netlify.toml`, `portal/netlify.toml`, `netlify/`, `portal/netlify/`, `scripts/bundle-functions.mjs` (and its step in the root `build` script)
- `src/lib/curriculumContent.ts`, if nothing else imports it
- Packages `@astrojs/netlify`, `@netlify/blobs`, `@netlify/functions`
- The Netlify branch in `portal/astro.config.mjs`, `build:netlify`, `PORTAL_ADAPTER`, the Blobs backend in `packages/school/src/flyers.ts`, the `Netlify-CDN-Cache-Control` headers, `queueClassReachSync`
- `portal/src/pages/api/ingest/netlify-forms.ts` and the `data-netlify` form attributes. Keep the `netlify-forms` label: old rows still use it.
- Tests that read those files, and `tests/e2e/preview.mjs`
- Variables `FLYER_SITE_ID`, `FLYER_BLOB_TOKEN`, `NETLIFY_FORMS_WEBHOOK_SECRET`, `CURRICULUM_ADMIN_TOKEN`

# Trinity Classical Academy

Monorepo for Trinity Classical Academy (Birmingham, AL). It holds two Astro apps that share one Postgres (Neon) database and one shared code package:

| App | Folder | Host | Netlify site | Base directory |
| --- | --- | --- | --- | --- |
| Public website | repo root | [trinityclassical.academy](https://trinityclassical.academy) | `tcabham` | repo root |
| TCA Portal | `portal/` | [portal.trinityclassical.academy](https://portal.trinityclassical.academy) | `tca-portal-al` | `portal` |

Staff admin lives inside the portal at `/admin` (`portal/src/pages/admin/`), gated by the signed-in person's admin role. There is no separate admin app. See [docs/architecture.md](docs/architecture.md) for how the two sites fit together.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/` | Public website (Astro pages, components, layouts, `src/lib/` helpers including admissions). |
| `public/` | Website static assets. |
| `netlify/functions/` | Website Netlify functions, bundled by `scripts/bundle-functions.mjs` into `netlify/functions-dist` at build time. |
| `portal/` | TCA Portal (Astro + React, `@astrojs/netlify`). Its own `netlify.toml`, scheduled/background functions in `portal/netlify/functions/`, UI gates in `portal/ui-eval/`, and notes in `portal/docs/`. |
| `packages/school/` | `@tca/school`, shared server code: schema, queries, sessions, passwords, email (Resend), flyer storage, scheduling and tours. |
| `scripts/` | Build helpers, local dev launcher and seeds (`scripts/dev/`), release tooling (`scripts/release/`), and one-off import/verification scripts. |
| `tests/` | Unit tests (`*.test.mjs`), Playwright and request suites (`tests/e2e/`), fixtures. |
| `docs/` | Architecture, deployment, release, and product/planning docs. |

npm workspaces: `packages/*` and `portal`.

## Requirements

- Node 22.23.4 or newer (see `.nvmrc`)
- npm
- Docker, for the disposable local portal database

## Install

```sh
npm install
```

Run from the repo root; this installs the website, the portal, and `@tca/school` together.

## Local development

Public website (Astro dev server, admissions API served from a local file store):

```sh
npm run dev
```

Disposable local portal (Docker Postgres `tca-dev-postgres` on 127.0.0.1:55440, portal at http://127.0.0.1:3500):

```sh
npm run dev:local             # start, migrate, seed an empty database
npm run dev:seed              # reset and load rich sample data
npm run dev:seed -- --empty   # reset to role accounts only
```

Defaults come from `.env.dev.example`; nothing connects to production. Role accounts, the Dev roles menu, safety guards, and remote setup are documented in [README-dev.md](README-dev.md).

Environment variable names for real deployments are listed in `.env.example` and [docs/architecture.md](docs/architecture.md). Never commit values.

## Build

```sh
npm run build                       # website: bundles functions, then astro build to dist/
npm run build --workspace=portal    # portal
npm run preview                     # preview the website build
```

## Testing

Unit tests use the Node test runner:

```sh
node --test --test-concurrency=1 tests/*.test.mjs
```

Other checks:

```sh
npm run test:dev:build                         # local dev code is excluded from production builds
DEV_LOCAL=1 node tests/dev-seed-smoke.mjs      # seed smoke test (needs a local Postgres DATABASE_URL)
node portal/ui-eval/run.mjs                    # programmatic portal UI gates
```

The Playwright scripts in `tests/e2e/` run against a seeded database and a running portal (`PORTAL_E2E_URL`); see [README-dev.md](README-dev.md) and `.github/workflows/portal-e2e.yml` for the exact setup.

### CI (GitHub Actions, on pull requests)

- `portal-e2e`: unit tests on a fresh Postgres 16, the local seed smoke test and `test:dev:build`, the website build, then the e2e seed, the portal dev server, and the Playwright/request suites listed in the workflow.
- `portal-ui-gates` (when `portal/`, `packages/school/`, or related tests change): ClassReach tests, `portal/ui-eval/run.mjs`, and `tests/chip-radios.playwright.mjs`.

## Deployment

Both sites deploy on Netlify from `main`; pull requests build deploy previews.

- **Website (`tcabham`)**: root `netlify.toml`. Runs `npm run build`, publishes `dist`, serves functions from `netlify/functions-dist`. Also holds caching/security headers and legacy-URL redirects.
- **Portal (`tca-portal-al`)**: `portal/netlify.toml`, base directory `portal`. Installs from the repo root and runs `npm run build --workspace=portal`. Its ignore rule also rebuilds when `packages/`, `src/lib/`, or the root lockfile change.

Both sites use the same `DATABASE_URL`. Deploy previews must use a separate Neon branch, never production. Schema changes apply on first request (`packages/school/src/schema.ts`); there is no separate migrate command.

Further reading:

- [docs/architecture.md](docs/architecture.md): two sites, one database; Netlify setup, DNS, environment variables
- [docs/release.md](docs/release.md): portal release checks and rollback
- [docs/deployment.md](docs/deployment.md): original website launch guide, plus the portal/database environment table
- [docs/local-dev.md](docs/local-dev.md): pointer to the local portal guide

## Product and planning docs

[docs/README.md](docs/README.md) explains the planning docs: [roadmap](docs/roadmap.md), page plans in `docs/pages/`, design notes, audits, and release write-ups in `docs/releases/`.

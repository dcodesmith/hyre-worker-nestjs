# Environments

`main` is the only long-lived code branch. It deploys automatically to development and is
manually promoted to production after verification and approval.

| Env | Lifetime | Fly app | Database | URL |
| --- | --- | --- | --- | --- |
| Preview | Opt-in via `preview` PR label; auto-stops when idle; torn down on unlabel/close | `hyre-worker-nestjs-pr-<n>` | Neon `preview/pr-<n>`, forked from `development` (2-day TTL) | `https://hyre-worker-nestjs-pr-<n>.fly.dev` |
| Development | Auto-stops when idle; wakes on request | `hyre-worker-nestjs` | Neon `development` | `https://hyre-worker-nestjs.fly.dev` |
| Production | Pre-launch: auto-stops when idle; after go-live: always on | `hyre-worker-nestjs-production` | Neon `main` | `https://api.tripdly.com` |

## Pre-launch cost settings (switch before go-live)

While the app is pre-launch, Fly machines in `fly.preview.toml`, `fly.toml`, and `fly.production.toml` are configured with `auto_stop_machines = "stop"` and `min_machines_running = 0` so idle environments sleep and allow Neon computes to scale to zero. PR previews only spin up when the `preview` label is applied to a PR.

Before launching to live customers:

1. In `fly.production.toml`, change `auto_stop_machines = "off"` and `min_machines_running = 1` so live traffic never hits a cold start and background schedulers run 24/7.
2. Verify Neon `main` compute sizing (for example `0.25 ↔ 2 CU` or `0.5 ↔ 4 CU` with autoscaling enabled).
3. Run the **Deploy Production** workflow (`fly-production.yml`).

## Rules

- Preview and development use non-production credentials and isolated Redis instances.
- Production uses a dedicated Redis instance and production integration credentials.
- Never point preview, local, or development `DATABASE_URL` at Neon `main`.
- Neon `main` must be protected. Preview branches are disposable; `development` is long-lived.
- The preview workflow creates `development` if it is missing and recreates only legacy preview
  branches whose parent is not `development`.
- Production migrations must be backward-compatible with the previous app release. A Neon safety
  branch is a recovery snapshot, not a substitute for expand-and-contract migrations.

## Automatic development deployment

`.github/workflows/fly-deploy.yml` runs after a merge to `main` or by manual dispatch. It creates or
reuses Neon `development`, stages its pooled and direct database URLs on the existing Fly app, runs
the release migration, and deploys the selected `main` code. Manual runs are restricted to `main`.

## First production deployment

Before running the production workflow:

1. Configure the protected GitHub `production` environment with a required reviewer.
2. Add an app-scoped `FLY_API_TOKEN` and Neon `NEON_API_KEY` to that environment.
3. Configure `hyre-worker-nestjs-production` with production secrets required by
   `src/config/env.config.ts`. This includes a dedicated `REDIS_URL`, email, Twilio Verify (SMS OTP),
   Meta WhatsApp Cloud API, Flutterwave, auth, storage, FlightAware, Google Maps, and OpenAI credentials.
4. Confirm DNS + Fly TLS certificate for `api.tripdly.com` are active, and point payment and
   Meta WhatsApp (`/api/webhook/whatsapp`) webhook destinations to `https://api.tripdly.com`.
5. Keep `ENABLE_MANUAL_TRIGGERS=false`.

Do not reuse the development Redis URL: both environments run queue processors and would consume
each other's jobs.

Meta WhatsApp Cloud API requires `META_WHATSAPP_ACCESS_TOKEN`, `META_WHATSAPP_PHONE_NUMBER_ID`,
`META_WHATSAPP_APP_SECRET`, and `META_WHATSAPP_VERIFY_TOKEN` as Fly secrets/vars. Inbound
booking-agent turns stay disabled until `WHATSAPP_BOOKING_AGENT_ENABLED=true`.

Production uses the Fly-managed Upstash database `hyre-worker-production` on the Fixed 250MB plan
in `lhr`. Eviction and automatic plan upgrades are disabled. Queue producers must keep completed
and failed history bounded; current defaults retain at most 100 completed and 50 failed jobs.
Review capacity at 60% usage and plan an upgrade before 80%.

## Releasing production

Production can be released manually or with `/release`. Both routes dispatch
`.github/workflows/fly-production.yml`; the command does not bypass GitHub Actions or the protected
production environment.

For a manual release, open GitHub Actions, choose **Deploy Production** from `main`, and enter:

- `ref`: a tested commit SHA contained in `main`.
- `version`: a new stable semantic version such as `v1.0.0`.

The workflow:

1. Validates that the version is new and greater than the latest stable GitHub release.
2. Confirms that the selected commit is contained in `main`.
3. Requires successful E2E, type-check, and development-deployment runs for that exact commit.
4. Re-runs unit tests, type checking, and the build.
5. Waits for approval from the GitHub `production` environment.
6. Creates a 14-day Neon safety branch from `main`.
7. Stages Neon `main` pooled and direct URLs without printing credentials.
8. Runs Prisma migrations in the Fly release command and deploys the selected commit.
9. Verifies the root response reports the selected production version and commit, and the health
   endpoint succeeds.
10. Creates the version tag and GitHub release with generated release notes.

The tag is created only after production is healthy. A failed test, rejected approval, failed
migration, failed deployment, or failed health check does not create a release.

For an application rollback, deploy the chosen earlier `main` SHA as a new patch release through
the same workflow. Only roll back across database migrations that remain compatible with that
earlier application version.

When a custom API domain is introduced, update `DOMAIN`, `AUTH_BASE_URL`, `TRUSTED_ORIGINS`,
and `FLUTTERWAVE_WEBHOOK_URL` together in `fly.production.toml`, and update the Meta WhatsApp
webhook callback URL in Meta App Dashboard to `<DOMAIN>/api/webhook/whatsapp`.

## Release versions

The service is currently unreleased development software. GitHub release tags are the source of
truth for production versions; the first official stable production release will be `v1.0.0`.
`package.json` has no version because this service is not published as an npm package.

`GET /` reports the running deployment independently of package metadata:

- preview: `pr-<number>-<short-sha>`;
- development: `dev-<short-sha>`;
- production: the selected release version, such as `v1.0.0`.
- local: both `deployment.version` and `deployment.commit` default to `local`.

The response includes the full deployed commit as `deployment.commit`. Preview, development, and
production workflows verify these values against the revision they deployed.

The repository skill at `.agents/skills/release/SKILL.md` powers `/release` in Cursor and
`$release` in Codex. Claude does not currently document automatic `.agents/skills/` discovery, so
Claude users must explicitly ask it to follow that file. The workflow inspects commits since the
latest GitHub release and recommends:

- `fix:` proposes a patch version.
- `feat:` proposes a minor version.
- `type!:` or a `BREAKING CHANGE:` footer proposes a major version.

The command shows the candidate SHA, proposed version, and changes before asking for confirmation.
It then dispatches the same manual production workflow and waits for the GitHub environment
approval. `/release status` is read-only, and `/release v1.2.3` requests an explicit version.
In Codex, use the corresponding `$release status` and `$release v1.2.3` forms.

The complete agent contract and manual procedure are in
[`docs/release-command.md`](release-command.md).

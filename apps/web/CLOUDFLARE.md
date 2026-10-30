# Cloudflare Workers deployment (TanStack Start)

`apps/web` deploys to Cloudflare Workers as a TanStack Start Worker built by
Vite and the [`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/).
Cloudflare Workers is the deployment target.

## Build and deploy commands

```sh
bun run build:cloudflare          # root: frozen install, workspace builds, vite build
bun run deploy                    # from apps/web: build:cloudflare + cf-wrangler build + cf deploy --prebuilt
```

`build:cloudflare` (`scripts/build-cloudflare.mjs`) installs from the root
lockfile, builds the workspace packages the app depends on, syncs the scene
manifests, and runs `vite build`. The build emits the Worker entry at
`dist/server/index.js` and the browser assets under `dist/client/`.

Deploys run through the Cloudflare **cf CLI**: `cloudflare.config.ts` is the
deploy source of truth (name, bindings, Hyperdrive, asset behavior) and
`wrangler.config.ts` supplies the tooling-side asset directory;
`cf-wrangler build` refreshes the Build Output under `.cloudflare/output/v0`
and `cf deploy --prebuilt` uploads it. `cf previews deploy` publishes a
preview version from the output built with `CLOUDFLARE_PREVIEW_BUILD=true`
and `cf-wrangler build --mode preview`.

**Preview isolation.** `cf-wrangler build --mode preview` does not swap
bindings: whatever `cloudflare.config.ts` returns is what the Preview Worker is
uploaded with. The config therefore branches on the build context
(`isPreview`, or `--mode preview`). A Preview Worker runs unreviewed
pull-request code, so it never gets the production Hyperdrive, the production
database, the auth secrets, or the Control Plane signer. It needs dedicated
preview resources, selected explicitly, all or none, through build variables:
`ADEA_PREVIEW_HYPERDRIVE_ID`, `ADEA_PREVIEW_AUTH_HYPERDRIVE_ID`, `ADEA_PREVIEW_SECRETS_STORE_ID`,
`ADEA_PREVIEW_DATABASE_URL_SECRET`, `ADEA_PREVIEW_AUTH_BASE_URL_SECRET`,
`ADEA_PREVIEW_AUTH_COOKIE_SECRET_NAME`, `ADEA_PREVIEW_AUTH_TRUSTED_ORIGINS_SECRET`.
The auth database uses its own preview Hyperdrive config (`ADEA_PREVIEW_AUTH_HYPERDRIVE_ID`) and
`AUTH_DATABASE_URL` secret (`ADEA_PREVIEW_AUTH_DATABASE_URL`) inside the selected preview store.
The app and auth Hyperdrives must point to the isolated preview database with distinct least-privilege
login roles. Preview also binds `ADEA_SIM_ORIGIN` to the isolated Sim Worker hostname.
The build fails if the selection is partial, names the production Hyperdrive or
Secrets Store, or names a secret that is a production secret or not a dedicated
`*PREVIEW*` secret.

With no selection the Preview build is **blocked** (`Preview deployment
blocked: no isolated preview resources are configured`). It does not fall back
to production bindings, and it does not publish an assets-only Worker: that
Worker serves the static client but answers every API route with a 500, and a
green Preview check for it would claim a working preview that does not exist.
The Preview caller uses `cloudflare-deploy.yml@v1.53.1` and passes the seven
selected values through its `build-env` input. Code Foundry restricts that
input to the seven `ADEA_PREVIEW_*` names and exposes them only to the Worker
build process. The caller still runs the `unavailable` guard path when no
selection is configured; it does not create preview resources. Creating those
resources is a separate decision. The Preview check is not a required status
check, so merging is not blocked by it.

`cloudflare-preview.yml` reports one of three outcomes, decided by
`scripts/preview-availability.mjs` with the same rules as `previewEnv`:

- **Unavailable, no isolated resources** (none of the seven `ADEA_PREVIEW_*`
  repository variables is set). The `unavailable` job passes and says so in a
  notice and the job summary. It still builds the Worker, runs the config,
  availability and workflow tests, and asserts that the preview build is
  refused with the guard message. Only the deployment is skipped, and no
  Cloudflare credential or deploy permission is present in that job.
- **Configured** (a complete, valid selection). The `preview` job deploys, and a
  failed deployment is a failed check.
- **Invalid** (partial, production-valued or non-preview selection). The
  `availability` job fails with the reason, and nothing else runs.
  `test/cloudflare-config.test.ts` pins all of this.

The production `wrangler.jsonc` keeps `main` pointed at the source entry
(`src/start/worker.ts`) because the Cloudflare Vite plugin requires that file
to exist while bundling. The plugin then writes the deploy-time manifest to
`dist/server/wrangler.json`. It carries the same Worker name, account, bindings,
and asset settings, with `main` rewritten to the built `index.js`. The plugin
also writes a `.wrangler/deploy/config.json` redirect. The legacy
`wrangler deploy` and `wrangler versions upload` commands (run from
`apps/web`) still use the built output automatically, and no step rewrites
`wrangler.jsonc`.

## One-time setup (Worker + GitHub Actions)

1. **Worker name.** `cloudflare.config.ts` sets `octy-web` (renamed from
   `adea-web`, which was renamed from `agent-hq-web`); `wrangler.jsonc` carries
   the same name for the legacy wrangler path. `cf deploy --prebuilt` takes its
   name and bindings from `cloudflare.config.ts`, not from `wrangler.jsonc`.
   Keep dashboard and config in agreement, otherwise CLI deploys miss the
   Worker. The name
   `adea-web` now belongs to the static company site in `adea-ai/site`.
2. **GitHub Actions deployment.** The repository-owned
   `.github/workflows/cloudflare-preview.yml` and
   `.github/workflows/cloudflare-production.yml` call the shared Code Foundry
   Cloudflare workflow. The Preview caller pins `v1.53.1` to pass the validated
   preview selection only to the build; the production caller currently pins
   `v1.49.0`. Earlier release `v1.36.4` omitted the production Build Output
   before prebuilt upload and failed with "no root config found" despite a
   successful Vite build. Configure these repository secrets:
   - `CLOUDFLARE_API_TOKEN`: scoped to deploy the `octy-web` Worker
   - `CLOUDFLARE_ACCOUNT_ID`: `aa2dc82d7e02aff12b77800a8201df3f`
     The workflows pass `deploy-tool: cf`: production runs
     `cf-wrangler build` + `cf deploy --prebuilt`, previews run
     `cf-wrangler build --mode preview` + `cf previews deploy --prebuilt`.
     Verify the PR preview before merging and the production run on the resulting
     main commit. The required validation checks do not include the post-merge
     production deployment. After the first successful Actions deployment, disable
     the old Cloudflare Workers Builds GitHub integration so there is one deploy
     owner and no duplicate builds.
     Do NOT use the app's plain `bun run build` for a workflow trigger (it does
     not stage the workspace dependencies), and do NOT add a `build` block to
     `wrangler.jsonc` (`no_bundle` is set because Vite already produced a
     bundled entry).
3. **Hyperdrive (edge connection pooling).** `adea-db` (id in `wrangler.jsonc`)
   fronts the Railway-managed PostgreSQL. Hyperdrive provides the pooling, so
   the origin is the database's own direct endpoint. The intended runtime role
   follows the `_app` naming convention and has no schema or database `CREATE`
   privileges or elevated attributes. The repository's `database-health.mjs`
   check validates those rules; application startup does not. Repository files
   cannot confirm which principal or grants are currently configured in
   Cloudflare, so verify the deployed binding through the approved operations
   process before claiming it meets this contract. If the binding must be
   recreated, use the direct URL for the target environment's `_app` role:
   ```bash
   wrangler hyperdrive create adea-db \
     --connection-string="$DATABASE_URL"
   ```
   The app reads the binding captured by the Worker entry at runtime
   (`src/server/worker-bindings.ts`, resolved in
   `src/server/database-connection.ts`) and falls back to `DATABASE_URL`
   anywhere it is absent (local dev, tests). The existing `postgres.js` driver
   and all Drizzle transactions work unchanged.
4. **Hosted values** (never committed):
   Every hosted value the Worker reads from `process.env` is declared in
   `cloudflare.config.ts` — the deploy source of truth for `cf deploy
--prebuilt`, which replaces the whole binding set on every deploy. A value
   that exists only as a dashboard secret disappears on the next deploy (this
   is how the 2026-10-01 migration took the marketplace proxy and the auth
   service down until the bindings were restored), so:
   - `CONTROL_PLANE_ORIGIN`, `CONTROL_PLANE_SIGNING_KEY_ID` and
     `CONTROL_PLANE_SIGNING_ISSUER` are plain `text` bindings (identifiers,
     not secrets);
   - `CONTROL_PLANE_SIGNING_KEY`, `DATABASE_URL`, `AUTH_BASE_URL`,
     `AUTH_SECRET`, `AUTH_DATABASE_URL`, and `AUTH_TRUSTED_ORIGINS` are
     `secrets-store-secret` bindings referencing the account Secrets Store.
     Secrets Store bindings resolve lazily, so the Worker entry hydrates them
     onto `process.env` before any handler runs
     (`src/server/worker-bindings.ts`).
   - `wrangler.jsonc` carries the same set for the legacy wrangler deploy
     path only; `cf deploy --prebuilt` ignores it. Keep the two files in sync.
     The Worker signs a five-minute Control Plane credential per request,
     scoped to the active workspace, with the Ed25519 key in the store record
     `ADEA_CONTROL_PLANE_SIGNING_KEY` (key id `adea-web-signer-2026-10`,
     provisioned 2026-10-06). Without that key every Control Plane request
     fails closed; there is no static-token fallback any more. The retired
     static credential (`adea-web-worker-v2`, key `adea-web-2026-10`) still
     has to be revoked on the Control Plane and its store record
     `AGENT_HQ_CONTROL_PLANE_PRODUCTION_SERVICE_TOKEN` deleted. Provision,
     verify and rotate the signer with the
     [Control Plane credentials runbook](../../docs/control-plane-credentials.md). Rotating `AUTH_SECRET` invalidates every Worker
     session. To add a hosted value: create the store record, add the binding to
     BOTH config files, and deploy.
     Access is additionally gated by an account allowlist: set the
     `ADEA_ALLOWED_EMAILS` variable (Worker → Settings → Variables, a
     comma-separated list of email addresses) to restrict sign-in and workspace
     access to those accounts and disable guest sessions. Unset or empty keeps
     the default open behavior (any authenticated account plus guests).
     Source values: the Cloudflare Secret Store is the source of truth for hosted
     values (the `ADEA_*` records); `.env.local` (gitignored) keeps local
     Development copies for day-to-day dev. Drop every `POSTGRES_*`/`PG*` duplicate of the same role.
5. **Local preview.** Copy `.dev.vars.example` to `.dev.vars` (gitignored),
   then `bun run preview`. Day-to-day dev is `bun run dev`, which runs the Vite
   dev server inside the Workers runtime using the same `wrangler.jsonc`
   bindings, so Hyperdrive and secrets behave like production.

## Resend authentication email cutover and rollback

Production selects `AUTH_EMAIL_PROVIDER=resend` and binds `AUTH_RESEND_API_KEY`
to the account Secrets Store record `ADEA_RESEND_AUTH_EMAIL_API_KEY`. Both
deployment configs declare the binding, so automatic releases retain it.
Preview Workers never receive this production key.

Before merging this cutover, verify `adea.dev` in the approved Resend account.
An authorized operator creates one sending-only key restricted to `adea.dev`
and enters it directly into the existing Cloudflare account Secrets Store as
`ADEA_RESEND_AUTH_EMAIL_API_KEY`. Do not put the value in chat, source, logs,
or a plaintext file. A dashboard-only Worker secret is not sufficient: the
next `cf deploy --prebuilt` replaces the Worker binding set. Confirm the store
record exists without revealing its value before approving this change.

After automatic deployment, verify the production provider variable and store
binding by name, then perform delivery acceptance only under its separately
approved test scope. An API response alone does not prove mailbox delivery.
The application does not send through Cloudflare after an uncertain Resend
outcome.

For rollback, revert this configuration change through the reviewed automatic
release path, removing the Resend provider and key bindings from both configs.
The adapter defaults to the existing Cloudflare `AUTH_EMAIL` binding. Confirm
Cloudflare sender and recipient eligibility before relying on that rollback.
Revoke or remove the Resend key only under a separate authorized action.

## Request handling and caching

- **Root document** (`/`) is rendered per request behind the entry policy in
  `src/start/worker.ts`. Unsigned visitors on an allowlisted deployment get a
  307 to `/auth/sign-in`; denied accounts render the early-access notice.
- **API routes** under `/api/*` always execute the Worker
  (`assets.run_worker_first`), so authorization runs on every call.
- **Static assets** (`/start-assets/*`, `/assets/*`, `/icon.svg`, `/favicon.ico`,
  `/apple-touch-icon.png`) are served directly by Cloudflare's asset layer
  without invoking the Worker.
  `public/_headers` sets immutable caching for hashed build output and a
  day-long cache with stale-while-revalidate for scene manifests.
- Every dynamic response the Worker produces is `Cache-Control: private,
no-store` with `X-Robots-Tag: noindex, nofollow, noarchive`
  (`src/start/http-policy.mjs`).

## Scene manifests and the hosted Agent Sim

This repository ships manifests only. The spatial engine (models, textures,
audio, runtime code) lives in the private `agent-sim` repo and is never built
into, packed with, or served from this app's assets, on the web or on desktop.
Agent Sim is an optional online-first surface served by a separately hosted
origin behind a session gate; see
[`docs/guides/hosted-agent-sim.md`](../../docs/guides/hosted-agent-sim.md) for the
launch, session and private-asset boundaries.

- **No engine in the build:** `scripts/pack-agent-sim.mjs` is a migration
  refusal. Setting `ADEA_AGENT_SIM_DIST` fails the build instead of staging a
  pack, and `/assets/agent-sim/` is not a mount of this app.
- **Hosted surface:** the HQ, room designer and character designer entries
  launch through `POST /api/sim/launch`. The production route issues nothing
  until an entitlement authority and `ADEA_SIM_ORIGIN` are installed, and a
  configured hostname alone grants nothing.
- **Everything else:** plain checkouts, forks, previews and builds without a
  configured Sim origin render the offline or unavailable notice. They do not
  fetch engine code or require credentials, and Chat and Dev do not depend on
  Sim availability.

`scripts/sync-assets.mjs` stages the tracked protocol manifests
(`packages/spatial/data`) into the app's public assets directory, so
plain checkouts build and test with zero setup.

- **Local dev:** nothing to fetch. `bun run dev` syncs manifests automatically.
- **Cloudflare Builds:** no asset variables needed.
- **GitHub release lanes:** `desktop-release-assets.yml` builds the desktop
  bundle without the engine, and its contents gate
  (`apps/desktop/scripts/verify-release-payload.mjs`) rejects Agent Sim payload
  in the app archive before publication.

## Release attribution (telemetry)

`scripts/build-cloudflare.mjs` stamps `DEPLOY_GIT_COMMIT_SHA` (plus the
`NEXT_PUBLIC_` twin the client bundle reads) from `git rev-parse HEAD`, so scene
telemetry keeps release labels without a hosting provider. An explicit
`DEPLOY_GIT_COMMIT_SHA` in the build environment always wins; Workers Builds
previews therefore report their own commit automatically. Navigation telemetry
subscribes to the router history in `src/start/router.tsx`.

## Database migrations

- **Cloudflare:** `.github/workflows/cloudflare-db-migrate.yml` runs
  `bun run db:verify` on pushes to `main` that change
  `packages/db/drizzle/**`, the verifier, or the workflow. It also supports
  manual runs and uses the `DATABASE_MIGRATION_URL` repository secret (an
  unpooled migration role with `sslmode=require`).
- Migration and production deployment run as independent workflows. The
  production workflow runs on every push to `main`; it does not wait for the
  migration workflow, and a migration failure does not automatically fail the
  deployment. Keep schema changes backward-compatible, and confirm a required
  migration has completed before relying on code that depends on it.
- Migrations run ONLY as the migration role (owner first-runs poison object
  ownership and break later migrator runs on `ALTER`). New branches need
  `GRANT CREATE ON DATABASE` for their migration role.

## Product origin move (adea.dev to octy.ink)

The product is served from `octy.ink`; `adea.dev` is the company site (a static
Worker named `adea-web`, built from `adea-ai/site`). This section is the
runbook and the acceptance plan. Every live step needs its own approval.
**Merging the rename pull request is itself a production deploy:** the
production workflow runs on every push to `main`, so the merge deploys
`octy-web` with the bindings in this change. That is why the records had to
exist first, and why `octy-web` publishes no `workers.dev` hostname.

### Configuration keys

| Binding                        | Service (reads it)                                                  | Store record, before                           | Store record, after                                 | Value, before        | Value, after                                  |
| ------------------------------ | ------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------- | -------------------- | --------------------------------------------- |
| `AUTH_BASE_URL`                | `octy-web` auth service (cookie scope, auth mail links)             | `ADEA_RAILWAY_PRODUCTION_AUTH_BASE_URL`        | `ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_BASE_URL`        | `https://adea.dev`   | `https://octy.ink`                            |
| `AUTH_TRUSTED_ORIGINS`         | `octy-web` browser auth and the same-origin check on browser routes | `ADEA_RAILWAY_PRODUCTION_AUTH_TRUSTED_ORIGINS` | `ADEA_RAILWAY_PRODUCTION_OCTY_AUTH_TRUSTED_ORIGINS` | not readable (store) | `https://octy.ink,https://adea.dev`           |
| `DESKTOP_AUTH_TRUSTED_ORIGINS` | desktop lane (optional variable, not bound in either config)        | none                                           | none                                                | unset                | unset                                         |
| `DEFAULT_CLOUD_ORIGIN`         | desktop release builds (`apps/desktop/scripts/cloud-config.mjs`)    | build constant                                 | build constant                                      | `https://adea.dev`   | `https://octy.ink`, in the desktop origin fix |

`AUTH_TRUSTED_ORIGINS` is the browser-auth list. It is not the desktop list:
desktop exchange, refresh, logout and revoke accept only the fixed loopback
shell origin `http://127.0.0.1:4789` (plus the development origin), or
whatever `DESKTOP_AUTH_TRUSTED_ORIGINS` names, and they refuse the web origins
`https://adea.dev` and `https://octy.ink` (the handler tests pin this).
Secrets Store values cannot be read back, so the current
`AUTH_TRUSTED_ORIGINS` value is unknown; the proposed value above is complete,
not a patch to the current one.

Unchanged and shared by reference: `AUTH_SECRET`, `AUTH_DATABASE_URL`,
`DATABASE_URL`, both Hyperdrive ids, the Control Plane signer and key id,
`CONTROL_PLANE_ORIGIN` and the `AUTH_EMAIL` sender binding.

Keeping `https://adea.dev` in the trusted list is an intentional, retained
trust surface (approved by the owner): browser auth requests that originate on
the company site's origin are accepted by the product. It is not origin
isolation between the company site and the product. Narrow the list to
`https://octy.ink` only in a separate, flagged auth-config change.

### Records and bindings

Create two new, separately named records in the account Secrets Store
`b3a1b4e8427a4d23ac7925cc18a7a2ac` with the values above, and change both
config bindings to them (`wrangler.jsonc` and `cloudflare.config.ts` carry the
same pair). Do not edit, rename or delete the old records. The earlier
`octy-web` deployments (formerly `adea-web`) were uploaded with the old
bindings, so a rollback restores them with the values they had. The records
exist (created 2026-10-24T21:39:45Z) and the live bindings already use them;
a binding to a missing record would fail the `octy-web` deploy.

### Exposure and access controls

- The account Access application named "All preview URLs" covers preview URLs
  for account members. It does not cover `adea.dev`, `octy.ink` or a
  `workers.dev` hostname. Cloudflare Access does not gate the product Worker,
  and no Access setup is planned; the earlier statement here was wrong.
- Current state (verified 2026-10-24 with `cf` reads): `octy-web` is the
  product Worker with the production bindings, reached through its `octy.ink`
  Custom Domain only, with `workers.dev` off. `adea-web` is the separate static
  company-site Worker (today the dashboard placeholder, no bindings), on the
  `adea.dev` Custom Domain with `workers.dev` off. Neither publishes a
  `workers.dev` hostname. The configs set `workers_dev: false`
  (`workersDev: false`) so a deploy does not re-enable one: a `workers.dev`
  hostname would publish the Worker with its production bindings and no Access
  in front of it.
- `cf deploy --prebuilt` runs in strict mode and aborts when the live Worker
  has a route the source does not declare. The first automatic deploy after the
  rename merge (run 40144533223, 2026-10-24 23:54Z) stopped on exactly that: the
  live `octy.ink` Custom Domain was missing from the source. Both configs now
  declare it (`domains: ['octy.ink']` in `cloudflare.config.ts`, a
  `custom_domain` route in `wrangler.jsonc`), unchanged from the live state and
  production only. Strict mode stays on. The `AUTH_EMAIL` send-email binding
  (sender `team@adea.dev`) was already declared identically in both configs.
- The second automatic deploy (run 40145978457, merge `a4dce16f`) aborted on two
  remaining differences. (1) `preview_urls`: with a route declared, Wrangler's
  implicit local default is false, but the live Worker has Preview URLs on
  (behind the "All preview URLs" Access application). Both configs now declare
  the live value (`previewUrls: true`, `preview_urls: true`), production only; no
  Preview URL is enabled by this and Access is unchanged. (2) The live Custom
  Domain record also carries `zone_name`, `enabled: true` and
  `previews_enabled: false`, which `@cloudflare/config` 0.23.0 cannot declare.
  `cf` 1.0.0-beta.14 and later normalize exactly those defaults before the strict
  comparison (local `enabled`/`previews_enabled` default to true/false; a remote
  `zone_name` the pattern already implies is dropped), so the `cf` dev dependency
  is pinned and a test guards that the normalizers are present.
- The third automatic deploy (run 40149890037, merge `2f3bfcde`) aborted on
  `send_email: [ { } ]` alone. `cf` reads the live `send_email` binding back with
  `destination_address` and `allowed_destination_addresses` as `undefined` own
  keys, which the local config omits; before 1.0.0-beta.20 the comparator counted
  those as removed keys, and removed keys are destructive. Nothing about the
  sender restriction (`team@adea.dev`) differed. `cf` 1.0.0-beta.20 is the first
  release that treats an undefined key as absent, and it still reports every real
  difference (another sender, a destination restriction, an extra binding, a
  different route, `enabled`, `previews_enabled`, `preview_urls`) as destructive.
  The `cf` dev dependency is therefore pinned to exactly 1.0.0-beta.20.
- `cf` 1.0.0-beta.20 declares `node` `^22.23.0 || ^24.22.0 || ^26.12.0`. The shared
  deploy workflow has no Node input and runs the runner image's own Node, and the
  `ubuntu-latest` image ships 24.21.0, so `cloudflare-production.yml` selects the
  `ubuntu-24.04` image (Node 22.23.3) through the workflow's `runner` input. Change
  it back to `ubuntu-latest` only once that image ships Node 24.22 or newer; a test
  pins the runner.
- Neither Worker config carries `ADEA_ALLOWED_EMAILS`, and `cf deploy` replaces
  the whole binding set, so a dashboard-only value would not survive a deploy.
  Account allowlisting is therefore not in force: sign-in and guest sessions
  are open on both the old and the new Worker. Restricting them is a decision
  for the owner and is not made by this change.

### Order

The production workflow deploys on every push to `main`, so merging the rename
deploys `octy-web`. Status on 2026-10-24 (UTC), with receipts in the project
files (`adea/website-split/2026-10-24-octy-web-rebind-receipts.md`):

1. Done: the two new records exist (created 21:39:45Z), old records untouched.
2. Done: the Worker was renamed `octy-web` in the dashboard, `octy.ink` is its
   Custom Domain, `workers.dev` is off, and its two auth bindings point at the
   new records (deployment `4dcb7ff6`, 21:50:06Z). This pull request makes the
   repository configs match that live state.
3. Merge this pull request (its own approval). The deploy re-applies the same
   bindings from `cloudflare.config.ts` (the source `cf deploy --prebuilt`
   uses; `wrangler.jsonc` is not read); confirm the CI deploy token can deploy
   `octy-web` first.
4. Only then let the company site build: `adea-web` is a separate static Worker
   connected to `adea-ai/site` `main` through Cloudflare's Git integration and
   serves `adea.dev`. No Route is added. Pin Node `22.23.4` for that build
   before relying on it. Do not push to this repository's `main` between the
   rename and the merge of this pull request: the old config still names
   `adea-web`.

### Installed desktop builds

The decision on 2026-10-24 was to cut over fully: no `adea.dev/api/*` Route is
created for installed builds. Release `v0.105.0` baked `https://adea.dev` in as
its cloud origin, so that build cannot reach the product API now that the
company site serves that hostname. The desktop origin fix changes
`DEFAULT_CLOUD_ORIGIN` to `https://octy.ink`; users need a release built from
that fix to restore sign-in and API access. The loss of service for older
installs is accepted.

- The authorize endpoint still continues on the origin named by
  `AUTH_BASE_URL` when a request arrives on `https://adea.dev`
  (`canonicalDesktopAuthorizationUrl`): the redirect issues nothing and sets no
  cookie. It only runs if a request reaches the product on `adea.dev`, for
  example if a Route is added later. It is kept, tested, and harmless.
- A Route, if ever wanted again, needs its own approval and the precedence
  check (a Route outranks a Custom Domain on the same hostname) on the live
  hostname first.

### Acceptance plan

Local (in this pull request): `test/integration/desktop-auth-legacy-origin.test.ts`
drives the real route handlers with an installed-build-shaped request: the
legacy authorize redirect (parse before redirect, every parameter preserved, no
cookie, no code, no provider lookup), the canonical request, and exchange,
refresh and logout from the shell origin on the legacy host, plus refusal of
the web origins. The helper test in `test/desktop-auth-navigation.test.ts` is
not evidence of client compatibility.

Live, each after its approval, with a recorded result and no email send:

1. `octy.ink` serves the product HTML. An unauthenticated GET of
   `/api/auth/desktop/refresh` returns the app shell because the handler
   answers only `POST` and `OPTIONS`; it is not a health signal. A real check
   of the endpoint needs an approved unauthenticated `POST` or `OPTIONS`.
2. The sign-in page renders; MX and TXT records and Email Routing status match
   their values before the change.
3. After the company site builds: `https://adea.dev/` is the landing page and
   `octy.ink` is unchanged.
4. Agent Sim web engine verification on `octy.ink` (the real proof of the host
   list change).

Rollback, in this order:

1. Emergency config rollback of `octy-web`: deployment `c028013b` (version
   `6b0f7135`, 19:50:43Z) carries the old bindings, so it restores
   `AUTH_BASE_URL=https://adea.dev` and the old trusted-origin list, which may
   not include `https://octy.ink`; the next fallback is `276df3b5` (version
   `b8b02e6a`). This restores configuration, not a proven working auth service
   on `octy.ink`: the serving hostname, `AUTH_BASE_URL` and the trusted origins
   must be consistent, and sign-in and refresh must be verified (with their own
   approval) before the rollback is called recovered. The old records are never
   edited. Re-read the deployment list first.
2. Company site: roll `adea-web` back to its previous deployment (the
   placeholder `b15c663f` until a landing deployment exists). This does not
   affect `octy-web`.
3. Domain: detach the `octy.ink` Custom Domain from `octy-web` only if the
   product must be served elsewhere, which then needs its own plan.

### Agent Sim

The web Agent Sim engine remote is gated by `OFFICIAL_AGENT_SIM_WEB_HOSTS` in
`packages/spatial/src/engine.ts`, now `adea.dev`, `adea.io` and `octy.ink`.
This build ships manifests only: `/assets/agent-sim/` is not a mount of this
app, and the hosted surface is gated by `ADEA_SIM_ORIGIN`. Nothing in the
`octy-web` build removes an engine pack. The `agent-sim` repository holds no
host list.

### Sessions

Cookies are host-only. Browser sessions and guest workspaces on `adea.dev` do
not carry to `octy.ink`; the data is untouched.

## Deliberate gaps / follow-ups

- Cloudflare Access does not gate this Worker (see "Exposure and access
  controls" above). `AUTH_TRUSTED_ORIGINS` lists the browser-auth origins the
  product accepts: `octy.ink`, plus `adea.dev` (retained by the owner).
- The desktop workspace boundary trusts exactly `http://127.0.0.1:4789` (the
  Electrobun shell's page origin) plus the fixed development origin
  (`src/server/desktop-workspace.ts`). If the Worker environment defines
  `DESKTOP_AUTH_TRUSTED_ORIGINS`, it must include
  `http://127.0.0.1:4789`; the previous shell's `tauri://localhost` value is
  rejected by validation and must be removed from the Cloudflare environment.
- `src/start/routes/api/scene-editor.ts` is dev-only (404s outside
  `NODE_ENV=development`) and imports `node:fs` lazily so it never enters the
  Worker bundle for production requests.
- No `next/image` usage existed; the workspace uses plain `<img>` elements, so
  no Cloudflare Images loader configuration is needed.
- Pull-request CI no longer creates a preview external provider branch. The database proof
  (`.github/workflows/database-proof.yml`) proves a disposable PostgreSQL
  instance on the loopback interface and gates PRs behind the
  `Prove Disposable PostgreSQL` check.

## Request work and local efficiency qualification

The Worker hydrates lazy Secrets Store bindings before request handlers. Each
isolate caches only resolved strings, by binding object, for 30 seconds. An
expired entry is refreshed before use; refresh failures remove the old process
environment value and are retried on the next request. A replacement binding
object has no cached value. For overlapping reads, the latest-started read owns that binding's cache and the
latest-started hydration owns its environment name. Late success/failure cannot
overwrite/delete a newer publication, including replacement binding objects.
Concurrent cold requests may each read the store;
request-owned I/O promises are never shared between Worker invocations. Secret
rotation can therefore take up to 30 seconds to reach a warm isolate. This cache
does not cache authentication or authorization decisions.

Browser workspace event subscriptions cancel the live stream and retry timer
while hidden, then resume once from their signed cursor when visible. A pending
retry deadline survives hiding; visibility/manual resume waits its remainder. Server
replay, authorization and resync remain authoritative. Desktop summary reads use
a 60-second visible-window interval and retain their immediate visibility
refresh. These changes reduce client/store work in local fixtures; production
CPU, subrequests and Hyperdrive changes require post-rollout observations. The
`exceededResources` status alone does not identify a CPU-only failure.

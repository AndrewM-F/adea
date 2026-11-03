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
login roles. Previews bind no `ADEA_SIM_ORIGIN`, so they render the Sim unavailable notice.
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
   `cloudflare.config.ts` declares every binding because `cf deploy --prebuilt`
   replaces the binding set. Production uses five script-scoped secrets:
   `DATABASE_URL`, `AUTH_DATABASE_URL`, `AUTH_SECRET`,
   `CONTROL_PLANE_SIGNING_KEY`, and `AUTH_RESEND_API_KEY`. Provision them through
   Wrangler's protected stdin/secret upload flow before deploying. Their
   `bindings.secret()` declarations retain them on subsequent cf deployments.
   Public origins, provider, signer key ID and issuer are text bindings, mirrored
   in `wrangler.jsonc`. Never put credential values in either configuration.
   Follow the [production rotation checklist](../../docs/production-credential-rotation.md)
   and [signer runbook](../../docs/control-plane-credentials.md).
   `ADEA_ALLOWED_EMAILS`, when configured, restricts sign-in/workspace access and
   disables guest sessions. Unset or empty retains the default behavior.
5. **Local preview.** Copy `.dev.vars.example` to `.dev.vars` (gitignored),
   then `bun run preview`. Day-to-day dev is `bun run dev`, which runs the Vite
   dev server inside the Workers runtime using the same `wrangler.jsonc`
   bindings, so Hyperdrive and secrets behave like production.

## Resend authentication email

Production selects `AUTH_EMAIL_PROVIDER=resend`. Its script-scoped
`AUTH_RESEND_API_KEY` must be sending-only and restricted to the verified
`adea.dev` domain; the sender is `team@adea.dev`. Preview Workers never receive
this credential. Upload replacements securely, verify a permitted test message
reaches the mailbox, then revoke the identified old key. An API response alone
is not proof of delivery. An uncertain Resend outcome must not trigger a second
send through another provider.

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

- **No engine in the build:** asset sync stages scene manifests only, and
  `/assets/agent-sim/` is not a mount of this app.
- **Hosted surface:** the HQ, room designer and character designer entries
  launch through `POST /api/sim/launch`. Production sets `ADEA_SIM_ORIGIN` to
  the frame Worker `https://agent-sim.adea-ai.workers.dev`. The route issues a
  launch code only to a workspace on the Sim allowlist, so the hostname alone
  grants nothing.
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

## Product origin and access

`octy-web` serves the product at `https://octy.ink`; the separate static
`adea-web` Worker serves the company site at `https://adea.dev`.
`AUTH_BASE_URL=https://octy.ink` controls product cookies and auth-mail links.
The owner-approved browser trust list remains
`AUTH_TRUSTED_ORIGINS=https://octy.ink,https://adea.dev`; this cutover does not
change that trust surface. Desktop auth uses its separate loopback-origin policy.

Both deploy configurations keep the live `octy.ink` custom domain,
`workers_dev: false` / `workersDev: false`, and preview URLs enabled behind
account Access. The account has both an all-preview application and an
`octy-web - Cloudflare Workers` Access application targeting the product Worker.
Anonymous product requests can therefore redirect to Access before reaching app
auth. Preserve that gate during deployment; an anonymous redirect is not proof of
a broken credential or a successful app login.
No new hostname, route, Access policy or desktop permission is introduced.
The pinned cf CLI normalizes live domain/send-email metadata for strict deploy
comparison. Strict comparison remains enabled; inspect and authorize actual
configuration changes rather than suppressing its warnings.

The account Secrets Store is shared with R2, vault and Turnstile records.
Moving this Worker's bindings does not authorize deleting the entire store.
The [rotation checklist](../../docs/production-credential-rotation.md) defines the
required inventory, tests and credential retirement evidence.

## Deliberate gaps / follow-ups

- Cloudflare Access does not gate this Worker (see "Exposure and access
  controls" above). `AUTH_TRUSTED_ORIGINS` lists the browser-auth origins the
  product accepts: `octy.ink`, plus `adea.dev` (retained by the owner).
- The desktop workspace boundary trusts exactly `http://127.0.0.1:4789` (the
  Electrobun shell's page origin) plus the fixed development origin
  (`src/server/desktop-workspace.ts`). If the Worker environment defines
  `DESKTOP_AUTH_TRUSTED_ORIGINS`, it must include
  `http://127.0.0.1:4789`; validation rejects non-HTTP origins.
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

Preview Workers hydrate their isolated lazy Secrets Store bindings before request handlers. Each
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

## Temporarily disable the hosted web document

`ADEA_WEB_UI_ENABLED` defaults to `"true"` in both deployment configurations.
Only the exact string `"false"` returns a clear, private/no-store 503 HTML response
for `GET /` and an empty 503 for `HEAD /`, including query-string deep links.
Other values or an absent binding preserve existing behavior. Root mutations
retain their existing 405 response.

This switch is **not** an authorization policy. Desktop guest bootstrap, all
`/api/*` routes (including the Pi relay WebSocket), static assets, `/invite`,
`/auth/sign-in` and `/auth/desktop/complete` retain their existing handlers and
authorization. Those auth documents are needed for optional desktop sign-in.
Do not use `ADEA_ALLOWED_EMAILS` for this purpose: it disables desktop guests too.
Do not protect the whole hostname or a root-prefix Access application to emulate
an exact-root document switch.

Enabling or disabling the live binding is a separate, explicitly authorized
operational change. Keep both deployment configs in agreement when changing the
release default; a later deployment can overwrite a dashboard-only value. This
change introduces the default-enabled switch only, not a production setting.

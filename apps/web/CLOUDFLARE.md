# Cloudflare Workers deployment (TanStack Start)

`apps/web` deploys to Cloudflare Workers as a TanStack Start Worker built by
Vite and the [`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/).
Cloudflare Workers is the deployment target.

## Build and deploy commands

```sh
bun run build:cloudflare          # root: frozen install, workspace builds, vite build
bun run deploy                    # from apps/web: build:cloudflare + cf-wrangler build + cf deploy --prebuilt
```

`build:cloudflare` (`scripts/build/build-cloudflare.ts`) installs from the root
lockfile, builds the workspace packages the app depends on, syncs the scene
manifests, and runs `vite build`. The build emits the Worker entry at
`dist/server/index.js` and the browser assets under `dist/client/`.

Deploys run through the Cloudflare **cf CLI**: `cloudflare.config.ts` is the
deploy source of truth (name, bindings, Hyperdrive, asset behavior) and
`wrangler.config.ts` supplies the tooling-side asset directory;
`cf-wrangler build` refreshes the Build Output under `.cloudflare/output/v1`
and `cf deploy --prebuilt` uploads it. `bun run deploy` records `octy-web@<commit>` as the
version's message; the automated release chain refuses to follow a live version without it, or
one deployed from a dirty checkout. `cf previews deploy` publishes a
preview version from the output built with `CLOUDFLARE_PREVIEW_BUILD=true`
and `cf-wrangler build --mode preview`.

**Keep `cf` and `wrangler` in step.** `cf-wrangler` ships inside `wrangler`,
and `cf deploy --prebuilt` reads only the Build Output version its own release
understands. `cf` 1.0.0-rc.x reads only `v1`; `wrangler` up to 4.162.0 writes
`v0`, which `cf` rc.x refuses with "This Build Output uses the older v0
format". Both are pinned exactly in `package.json` (`cf` 1.0.0-rc.2, `wrangler`
4.164.0, which share miniflare 5.20261117.0-beta). Bump them together, and
check the pair with `cf-wrangler build && cf deploy --prebuilt --dry-run`,
which runs the checks without uploading.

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
No preview is deployed from merge requests: no isolated preview resources
exist, and creating them is a separate decision.

The GitLab merge request job `cloudflare-preview-guard` (`.gitlab-ci.yml`)
proves that state with `scripts/desktop/preview-availability.ts`, which applies the
same rules as `previewEnv`:

- **Unavailable, no isolated resources** (none of the seven `ADEA_PREVIEW_*`
  variables is set). The job builds the Worker, runs the config and
  availability tests, and asserts that the preview build is refused with the
  guard message. No Cloudflare credential is present in the job.
- **Configured or invalid** (any `ADEA_PREVIEW_*` value is set). The job fails:
  a partial, production-valued or non-preview selection fails
  `preview-availability.ts`, and a complete selection is not `unavailable`.
  Deploying a preview needs a deploy step first.

`test/cloudflare-config.test.ts` pins the rules.

The job runs only in merge requests that change the Cloudflare configuration,
the guard's scripts, `package.json` or `bun.lock` (its `rules: changes` list).
The Worker build and the two test files also run in `build` and `unit`.

The production `wrangler.jsonc` keeps `main` pointed at the source entry
(`src/start/worker.ts`) because the Cloudflare Vite plugin requires that file
to exist while bundling. The plugin then writes the deploy-time manifest to
`dist/server/wrangler.json`. It carries the same Worker name, account, bindings,
and asset settings, with `main` rewritten to the built `index.js`. The plugin
also writes a `.wrangler/deploy/config.json` redirect. The legacy
`wrangler deploy` and `wrangler versions upload` commands (run from
`apps/web`) still use the built output automatically, and no step rewrites
`wrangler.jsonc`.

## One-time setup (Worker + release tooling)

1. **Worker name.** `cloudflare.config.ts` sets `octy-web` (renamed from
   `adea-web`, which was renamed from `agent-hq-web`); `wrangler.jsonc` carries
   the same name for the legacy wrangler path. `cf deploy --prebuilt` takes its
   name and bindings from `cloudflare.config.ts`, not from `wrangler.jsonc`.
   Keep dashboard and config in agreement, otherwise CLI deploys miss the
   Worker. The name
   `adea-web` now belongs to the static company site in `adea-ai/site`.
2. **Protected deployment.** The GitLab validation pipeline builds the
   deployable Worker without credentials. The reviewed production path is
   [Local Release](https://gitlab.com/adea-ai/misc/local-release), step
   `release-local.sh web adea`. It starts in dry-run mode. Production
   deployment requires verified GitLab evidence, the scoped Cloudflare
   credentials and explicit operator activation. The old GitHub Actions
   workflow is no longer executable.
3. **Hyperdrive (edge connection pooling).** `adea-db` (id in `wrangler.jsonc`)
   fronts the Railway-managed PostgreSQL. Hyperdrive provides the pooling, so
   the origin is the database's own direct endpoint. The intended runtime role
   follows the `_app` naming convention and has no schema or database `CREATE`
   privileges or elevated attributes. The repository's `bun run db:health`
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
   The Control Plane origin is private: `CONTROL_PLANE_API` is a Workers VPC
   service binding (`octy-control-api`, a Cloudflare Tunnel to control-api's
   `.railway.internal` host and port), and `CONTROL_PLANE_ORIGIN` names that host
   over plain HTTP. It needs control-api listening on IPv6 (`::`). It is not
   `remote`, so local sessions and CI builds never reach it and fail closed.
   Follow the production rotation checklist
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
  (`src/start/http-policy.ts`).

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
- **Hosted surface:** the Agent Sim, room designer and character designer entries
  launch through `POST /api/sim/launch`. Production sets `ADEA_SIM_ORIGIN` to
  the frame Worker `https://agent-sim.adea-ai.workers.dev`. The route issues a
  launch code only to a workspace on the Sim allowlist, so the hostname alone
  grants nothing.
- **Everything else:** plain checkouts, forks, previews and builds without a
  configured Sim origin render the offline or unavailable notice. They do not
  fetch engine code or require credentials, and Chat and Dev do not depend on
  Sim availability.

`scripts/build/assets/sync-assets.ts` stages the tracked protocol manifests
(`packages/spatial/data`) into the app's public assets directory, so
plain checkouts build and test with zero setup.

- **Local dev:** nothing to fetch. `bun run dev` syncs manifests automatically.
- **Cloudflare Builds:** no asset variables needed.
- **Desktop release lane:** the GitLab tag pipeline builds the desktop
  bundle without the engine, and its contents gate
  (`apps/desktop/scripts/verify-release-payload.ts`) rejects Agent Sim payload
  in the app archive before publication.

## Release attribution (telemetry)

`scripts/build/build-cloudflare.ts` stamps `DEPLOY_GIT_COMMIT_SHA` (plus the
`NEXT_PUBLIC_` twin the client bundle reads) from `git rev-parse HEAD`, so scene
telemetry keeps release labels without a hosting provider. An explicit
`DEPLOY_GIT_COMMIT_SHA` in the build environment always wins; Workers Builds
previews therefore report their own commit automatically. Navigation telemetry
subscribes to the router history in `src/start/router.tsx`.

## Database migrations

- **Cloudflare:** run the protected Local Release `web-db adea` step for
  reviewed migrations. It calls `bun run db:verify` with the existing
  migration role and requires successful integration evidence before applying
  changes. The old GitHub Actions migration workflow is not executable.
- Keep migrations backward-compatible, and confirm a required migration has
  completed before deploying code that depends on it.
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
The rotation checklist defines the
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
- No `next/image` usage existed; the workspace uses plain `<img>` elements, so
  no Cloudflare Images loader configuration is needed.
- Pull-request CI no longer creates a preview external provider branch. The Database Proof
  jobs in `.gitlab-ci.yml` (`db-proof-*`) prove a disposable PostgreSQL
  service with TLS on the loopback interface in every ready merge request.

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

### Requests run in a Durable Object

Workers Free allows a Worker invocation 10 ms of CPU. An authenticated request needs about that much
for the database driver alone, so sustained use was refused with empty 503s (`exceededResources`).
The Worker therefore hands each request to a `RequestRunner` Durable Object
(`src/server/request-runner.ts`), whose invocations have their own 30 s budget, and which runs the
same handler with the same authentication. The Worker serves these itself: preflights, WebSocket
upgrades, the workspace event stream, the simulator's routes and every guest link path, however its
letters are encoded.

- **Deploys.** Each deployed version has an object of its own, named after `CF_VERSION_METADATA`. An
  active object keeps its old code for up to 300 s after a deploy, so a shared one would go on
  rendering the old asset names. `code_update_strategy` is not used: it applies to the whole Worker
  and would reset the machines' `PiDeviceRelay` sockets. An object that finds itself on another
  version's code runs nothing and says so, and the Worker serves the request.
- **When the object fails.** The Worker serves a read itself. It serves a write itself only if the
  object certainly did not start it (Cloudflare turned it away, or the object was on another
  version) and the body was at most 64 KiB with a declared length, because handing a request over
  uses up its body and the Worker keeps a copy of small ones only. Any other write answers 503 and is
  never run twice.
- **Object requests.** The account's free allowance is 100,000 a day, shared with `PiDeviceRelay` and
  `PasswordHasher`. The runners stop at 60,000 together (UTC day) and the Worker takes over until the
  next day. Each stores its count within 5 s of a request, before it can go idle; a reset loses those
  seconds at most. A registry object lists the day's versions so that their counts add up.
- **Object duration.** The free allowance is 13,000 GB-s a day for the whole account, not for each
  object. A runner that is awake all day uses 11,059 of it, which leaves 1,941 for `PiDeviceRelay`,
  `PasswordHasher` and the overlap of two versions after a deploy. The whole account used 16 to 36 a
  day on Dec 20 and 21, before the runner. If the allowance is spent, every object call fails until
  00:00 UTC, the relay's included, so watch it after each change that adds object time.

Unlike a Worker invocation, an object does not close sockets when a request ends, so the request
scope closes the database client there (`shouldCloseDatabaseWithRequest`).

**Rolling back.** Once a deploy has created the `RequestRunner` class, Cloudflare refuses a rollback
to any version from before it. To turn the runner off, roll forward: remove the `REQUEST_RUNNER`
binding from `cloudflare.config.ts` and `wrangler.jsonc`, keep the class and its `exports` entry, and
deploy. The Worker then serves every request itself.

## Octy at octy.ink

`octy.ink` serves Octy only. Every page needs a signed-in account (and the
allowlist, when one is configured): a signed-out visitor to any path that is
not open is sent to `/auth/sign-in`, never to a 404. The root opens `/today`.
Open paths are `/auth/*`, `/invite`, `/api/*` (each route answers for itself),
framework `/_*` endpoints and files. The browser workspace document is gone
from the deployed site; only local development keeps it at `/`, for the
browser tests. The policy lives in `src/start/http-policy.ts`
(`documentGate`).

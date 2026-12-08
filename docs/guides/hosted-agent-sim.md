# Hosted Agent Sim integration

Agent Sim is an optional online-first surface. The app's HQ, room designer,
and character designer entries use `HostedSimEntry` and the existing hosted
component. Chat and Dev stay in the bundled UI; they do not subscribe to Sim
launch state. A failed Sim launch does not revoke their workspace identity.

## Boundaries

- `GET /api/sim/config` returns the configured exact frame origin. The server-only
  `ADEA_SIM_ORIGIN` has no hostname default. Local HTTP requires an explicitly
  injected loopback allowance in the acceptance fixture; the production route
  does not enable it.
- `POST /api/sim/launch` carries the existing API client's authentication and
  cancellation signal. `createSimApi` admits only exact trusted host origins
  and bounds JSON to 4096 bytes. Only after those checks and a valid HTTPS frame
  origin does `sim-api.ts` load the database-backed issuer: the authenticated
  principal, `workspace.read`, and the deny-by-default workspace/surface
  allowlist are independent gates. A missing or invalid origin, foreign caller,
  or malformed body does not open the database; a missing grant or a failed
  authority lookup issues no code. A hostname alone grants nothing.
  On the client, a 401 or 403 launch answer is a denial, not an outage: an
  unauthenticated one shows the sign-in notice with its Sign in action, any other
  shows the not-included-in-this-account notice. A network failure, a timeout or
  a server error keeps the "did not respond" notice with Try again.
- `createSimHost` runs at a distinct origin and cookie host. Its public frame
  document and bootstrap contain no private engine bytes. CSP admits only the
  configured exact parents and self-hosted scripts, with the WebAssembly-only
  directive needed by the existing decoder. No generic JavaScript eval is enabled.
- The frame captures its parent origin, nonce, and home/work scene from a fragment,
  then clears it. No launch code or session goes in a URL. The frame accepts only
  the configured parent window/origin/nonce and the closed existing bridge schema.
- The frame is a different origin and cannot read the app's theme, so the host
  sends it: a `theme` hint in the fragment for the first paint, `host.theme`
  (`light` or `dark`) just before `host.launch`, and `host.theme` again whenever
  the app's `.dark` class changes. The frame sets `.dark`, `data-theme` and
  `color-scheme` on its root, so the engine's design tokens and the frame's
  system colours match the app. Without a theme it follows the system preference.
- `host.launch` is exchanged once at `/session`. The merged exchange service sets
  the existing Secure, HttpOnly, SameSite=None, Partitioned `__Host-adea-sim` cookie.
  The frame imports private engine code only after that exchange succeeds.
- Every request under the configured asset prefix (for example `/assets/agent-sim/*`) checks the Sim session and expiry before
  reading storage. Engine entry access is bound to the session's surface. Responses
  use `private, no-store`; there is no public asset alias or direct storage URL.
- Purchased models are served only inside the product, to signed-in sessions, never as
  standalone downloads. The third-party packs (the `models/` tree of the export) are
  readable only through the session-gated asset route: no anonymous URL, no directory
  listing, no bundle, and `private, no-store` so no shared CDN cache keeps a copy. Content
  of unknown source (the horizon photos under `models/backgrounds/`) is withheld by both the
  publisher and the reader. The record of this decision is `PROVENANCE.md` in the assets
  repository.
- `/configuration` publishes the public asset prefix and entry-file names. The frame
  bootstrap reads only that validated contract; the names are not secret, and the
  asset contents stay behind the session gate.
  Storage adapters must confine reads to the private export and reject escaping links.
- Disposal aborts exchange, removes listeners, and unmounts a late engine result.
  Existing private exports register the same mount API; no engine source or binary
  is copied into this repository.

## The approved service composition

The source provides the two service compositions behind explicit ports. The Adea
route now connects its issuer to the current app database, workspace principal,
`workspace.read` authorization, and deny-by-default allowlist. The separate host
composition remains inert until deployed with its required bindings.

- `apps/web/src/server/sim-launch-service.ts` composes the launch. The authenticated principal, the
  workspace read authorization and an explicit entitlement policy decide it, in that order. Only
  the policy may answer `entitled`; membership alone never entitles. The code store is bound to
  the workspace the entitlement verified, so a code cannot be issued against a workspace the
  account may not use.
- `apps/web/src/server/sim-host-service.ts` composes the separately hosted service. It redeems one
  single-use code per launch, mints the sim-only cookie, looks the session up in durable storage
  and asks the entitlement policy about the workspace and surface the stored row names. The
  workspace and surface never come from the request.
- `apps/web/src/server/sim-private-assets.ts` reads the engine export from one named private
  location. The location is a plain identifier, not a URL or an alias, the request path cannot
  select a key outside it, and the reader returns the object rather than an address. Whether the
  storage location itself is private; its access control list, and any public alias the storage
  provider may expose for the same objects, is a deployment prerequisite of the approved service,
  not something this source decides.
- `packages/db/src/sim-launch-ports.ts` adapts the durable tables to those ports: one code store
  per verified workspace for the issuer, a redeeming-only store for the hosted service, and the
  session lookup behind the private asset gate.

The Worker composition requires `SIM_EXPORT_PREFIX`, a nonempty slash-separated path of ASCII
letters, digits, underscores or hyphens. It prepends that prefix to every validated export key;
missing or malformed prefixes refuse configuration before the authority is reached. The bucket
must still be private and the selected prefix must contain only a rights-approved export.
The R2 adapter supplies known MIME types when metadata is absent; unknown types remain octet-stream.

`bun scripts/build-sim-host.ts apps/web/dist-sim-host` builds the dedicated Worker module and
embeds the public frame bootstrap. `scripts/write-sim-host-wrangler-config.mjs` generates its
deployment config. The `sim-frame-host` job in `.gitlab-ci.yml` validates both in every ready
merge request (helper tests, generated config, build and a Wrangler dry run) and deploys nothing.
A deploy is a manual release step from `main` with the Cloudflare credentials:
`node scripts/verify-sim-host-deployment-prerequisites.mjs`, then
`node scripts/write-sim-host-wrangler-config.mjs`, the build above,
`bunx --bun wrangler deploy --config sim-host.deploy.wrangler.json` in `apps/web`, and
`node scripts/check-sim-host-live.mjs https://agent-sim.adea-ai.workers.dev https://octy.ink`. The frame Worker has no database, Hyperdrive,
Durable Object or secret. It holds the private R2 export (`SIM_EXPORT`) and one Service Binding,
`SIM_AUTHORITY`, to the `SimAuthority` entrypoint the app Worker exports
(`apps/web/src/start/sim-authority-entrypoint.ts`). That entrypoint has no `fetch` handler, so no
public route on either Worker reaches it, and it offers only redemption, session lookup, the
allowlist lookup and a liveness check. Nothing on the binding issues a code or changes a grant.

The database-backed issuer binds a code to the authenticated membership row while holding its
authorization fence. Membership removal or role change invalidates that row's codes and sessions;
re-adding a member creates a different membership identity and cannot revive them. Legacy rows with
no membership binding are refused by the dedicated Worker. Each private read asks the authority
whether the session is live, under the Sim authority fence, both before and after the bytes are
read: archiving, deleting the workspace, removing the member or withdrawing the grant cuts off a
live session on its next asset read, and a revocation that commits while a read is in flight
refuses the bytes already read. The private lookup and body read have a 15-second deadline and a
16 MiB per-file limit; the chosen export must fit that limit.

The [approved service composition](../plans/hosted-sim-approved-service-composition.md) records the
route wiring and remaining deployment prerequisites. Migrations 0059 and 0064
remain source only; no test grant, host, binding, or live asset location is
created by this change.

## Local acceptance

Use the repository's pinned Bun and frozen dependencies, build workspace
prerequisites with `bun run build:web-deps`, then run:

```sh
bun test apps/web/test/sim-host-config.test.ts apps/web/test/sim-http.test.ts apps/web/test/sim-frame.test.ts
bun test apps/web/test/sim-launch-service.test.ts apps/web/test/sim-host-service.test.ts apps/web/test/sim-private-assets.test.ts
bun test apps/web/test/sim-offload-browser/acceptance.test.ts
bun test apps/web/test/sim-offload-browser/composition-acceptance.test.ts
bun scripts/check-hosted-sim-desktop-client.ts
ADEA_SIM_TEST_EXPORT=/path/to/existing/private/export \
  bun scripts/check-hosted-sim-desktop-save.ts
ADEA_SIM_TEST_EXPORT=/path/to/existing/private/export \
  bun test apps/web/test/sim-offload-browser/acceptance.test.ts
```

The browser lane requires the existing Playwright Chromium installation. It is
separate from the ordinary unit lane. It starts disposable loopback services,
uses an explicit test entitlement and in-memory reference stores, and mounts the
actual app entry, host component, frame bootstrap, and exchange/asset boundaries.
The optional private export stays on the local machine. Local screenshots stay
under the temporary evidence directory and are not uploaded or committed.

The composition acceptance lane runs the approved composition on both sides of the
launch against disposable in-memory stores: an entitled workspace reaches the
optional view and its private entry, a workspace the principal may read but the
entitlement policy does not entitle reaches the independent entitlement gate and
receives no launch code, no session and no private read, a workspace the
principal may not read is refused before the policy is asked, and the rest of the
app stays usable when the optional view is refused. Its browser API uses the same
`createSimApiRouteHandlers` factory as production and injects only the disposable
issuer composition; it never calls `applicationDatabase()`.

The HTTP lane covers denial before private storage reads, single-use code replay,
session expiry, surface binding, missing authority, foreign origins, and bounded
requests. Frame lifecycle tests cover foreign messages, duplicate launch, failed
exchange, and disposal during a pending mount. The browser lane checks the actual
partitioned cookie, separate cookie hosts, no Sim cookie on Adea API requests,
an expired-session refusal followed by a fresh launch, and a fresh Sim launch after reconnect. Its small Chat/Dev panels qualify frame isolation only. The separate `check-hosted-sim-desktop-client.ts` command serves the actual built desktop UI with disposable API/bridge fixtures and verifies that its real Chat/Dev screens remain reachable while Sim is unavailable or offline. Neither fixture proves native authorization or offline cloud execution.

## Desktop payload proof

Asset sync emits only the tracked scene manifests. The desktop loopback server refuses the former engine mount.
The client build checks its output with `check-desktop-sim-payload.mjs --client`;
the release workflow checks the inner installed archive with `--archive` before
publication. Existing published installers are not changed by this source patch.

## Parent navigation and persistence

The reviewed bridge dependency adds closed `frame.navigate` requests for the two
designers and an acknowledged `frame.character.save` request. The frame uses
`createCharacterSaveClient`; an engine save succeeds only after its exact host
response. The app checks cancellation, workspace, surface, and the active bridge
nonce before synchronously committing the character to the parent URL. That
nonce identifies the launch attempt. The write preserves history state, unrelated
query values, and the hash, then notifies the router. No asynchronous write can
land after a cancelled attempt. HQ and reopened designers read the route's
current character instead of the initial mount snapshot.

The private engine hooks merged in AgentSim PR #111. Each HQ transition ends
its current attempt and requests a fresh designer grant. Character editing remains
reactive; edits made during an acknowledgement remain dirty and open. Standalone
designer URL persistence remains supported by the private engine.

The actual-built-client save command uses a private local export and disposable
API/bridge/entitlement/storage fixtures. Its final zero-error assertion deliberately
keeps rendering failures visible. Embedded GLB textures use blob fetches. The
user-approved isolated Sim document policy is `connect-src 'self' blob:`; the
regression fixes every other directive and leaves the app API policy and private
asset session gates unchanged. This grants no live deployment authority.

### Unexpected frame reloads

A live iframe can reload when the app moves its DOM subtree. The app wrapper
replaces that frame once with a new bridge attempt and a fresh authorized launch
grant. It never resends a consumed launch code or accepts a ready replay in the
old controller. A repeated unexpected reload shows the existing unavailable
notice and requires the user to retry. Retired frame listeners are removed.

Bootstrap configuration work waits until native load handling finishes. A
cancellable next-task fallback permits startup when background documents suspend
painting; disposing the document cancels pending work. Genuine configuration
failures stay observable.

## Remaining production decisions

The production route uses the existing authenticated principal resolver, workspace
read authorization, and `createSimAllowlistPolicy` over the app database. Only an
explicit per-workspace/surface row can entitle; membership alone never does.
Migrations use the existing protected Local Release `web-db adea` step.
For an authorized operator, the existing guarded entry point is
`bun --cwd packages/db --conditions=development src/sim-allowlist-run.ts`
with the migration-role connection from the approved secret store. The
operator supplies `SIM_ALLOWLIST_ACTION` and `SIM_ALLOWLIST_OWNER_EMAIL`,
and sets `SIM_ALLOWLIST_WORKSPACE_NAME` or `SIM_ALLOWLIST_SURFACES` when
necessary. Never put credentials in the command line or a workflow input.
The retired GitHub workflow no longer executes. The browser
acceptance fixture supplies disposable in-memory stores and authority; it never
targets the application database.

The first-cohort policy is a deny-by-default per-workspace allowlist. The hosted service serves the
purchased third-party packs only to signed-in sessions inside the product (owner decision,
2026-11-28) and withholds content of unknown source, and the next stable desktop release treats
Virtual as online-only. See the decisions table in the approved service composition.

The local reference stores and entitlement fixture are not production substitutes.

The earlier [hosted Sim bridge follow-up](../plans/hosted-sim-bridge-follow-up.md)
records the coordination proposal; merged PR #1450 supplies the bridge contract.
The [parent-save evidence](../evidence/hosted-sim-parent-save-local-2026-10-17.md)
records the actual-client designer round trips and fresh installed payload proof.
The [production composition proposal](../plans/hosted-sim-production-composition.md)
specifies the remaining entitlement, storage, runtime policy, and live authority decisions.

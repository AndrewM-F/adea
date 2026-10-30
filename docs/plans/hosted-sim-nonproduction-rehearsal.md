# Hosted Agent Sim: non-production rehearsal plan

Status: source path and credential-free qualification are complete; live hosting and authenticated
in-app acceptance remain pending. Read-only inventory on 2026-10-30 confirmed the existing Railway
project `adea-sim-rehearsal`, environment `rehearsal-7d`, PostgreSQL service and database
`sim_rehearsal`. The Cloudflare Hyperdrive configuration name remains
`adea-sim-rehearsal`; it is a config name, not the PostgreSQL database name. The existing service
endpoint is `tokaido.proxy.rlwy.net:23573`. No Sim Worker or Hyperdrive config exists. The empty
Cloudflare R2 bucket `adea-sim-rehearsal` has no custom domain and its managed public domain is
disabled. The Railway environment is not marked ephemeral and its PostgreSQL service has a 5 GB
volume, so the environment name is not a TTL guarantee. The rehearsal has a $5 cost ceiling and a
fixed teardown deadline of 2026-11-04 03:09:10 UTC; do not reset or extend that window.

Read-only SQL inventory found 68 rows in `app.__drizzle_migrations`. The last row is migration
`0067_tearful_vector`, and its stored hash
`77ca0488895c27ad4f8a5f952e4b8faa52d573b4459b4cd88d0a58a11335ddf6` matches SHA-256 of the
canonical `packages/db/drizzle/0067_tearful_vector.sql` in main. Treat migrations `0059` and
`0064` as already present on this rehearsal database; verify the ordered ledger and required
tables read-only before acceptance, and do not reapply them. The existing `sim_launch_runtime`
NOLOGIN role has no role memberships; `sim_host` does not yet exist. Its verified grants are
CONNECT and TEMPORARY on the database (no database CREATE), USAGE on schema `app` (no schema
CREATE), SELECT on `app.sim_launch_codes`, `app.sim_sessions`, and
`app.sim_workspace_allowlist`, UPDATE on `app.sim_launch_codes`, and INSERT on
`app.sim_sessions`; it has no sequence or routine grants. Give the new `sim_host` login
membership in this existing group role so it inherits these privileges. Do not grant tables
directly to `sim_host` or widen `sim_launch_runtime`. No credential or database grants were changed.

The deployment workflow is manual and defaults to validation only. Its read-only preflight checks
the Hyperdrive configuration name, actual PostgreSQL database and login separately, disabled query
caching, and private R2 alias/prefix state. These identity checks do not prove SQL grants. Existing
Adea production Hyperdrive configs target live app databases and must not be reused.

## Purpose

Prove the live half of the hosted Agent Sim once, on scratch resources that are removed afterwards,
before anything is considered for production. The rehearsal answers the live acceptance items L1 to
L10 of the readiness plan. It uses no production data and no real customer workspace.

## Scope and limits

- One scratch Worker on `https://agent-sim-rehearsal.adea-ai.workers.dev`, distinct from the app's
  cookie host. The account's Workers subdomain is `adea-ai`; the Worker has not been deployed.
- One test workspace on the allowlist (G1), one surface at a time.
- The existing private R2 rehearsal bucket and Railway rehearsal database only. No production
  database and no production schema change.
- Adea-owned assets only (`scenes/sim/assets/`). The third-party packs stay withheld (G4).
- A named teardown owner, the existing $5 cap, and the fixed teardown deadline above; do not reset the seven-day clock.

## Preconditions (all source work, no live step)

1. The inert Worker entry exists and fails closed with no composition.
2. The allowlist policy exists with its lookup port.
3. The private reader withholds the third-party prefixes.
4. The export layout has been compared with the provenance record, so no withheld pack reaches the
   scratch location by another path.

## Steps, in order, each separately authorized

| #   | Step                                                                                                                                                                                                                                                            | Gated as                               | Teardown                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------ |
| 1   | Read-only verify the ordered migration ledger, the canonical latest hash, and required `app` tables on `sim_rehearsal`; do not rerun migrations `0059` or `0064`                                                                                                | read-only check                        | none                                       |
| 2   | Create dedicated `sim_host` LOGIN with no elevated role attributes and membership in existing `sim_launch_runtime`; verify effective privileges remain limited to its existing grants on the three Sim tables                                                   | credential                             | revoke membership and drop `sim_host`      |
| 3   | Confirm the R2 rehearsal bucket contents and ACL; upload only the provenance-approved Adea-owned export after its exact file manifest is approved                                                                                                               | asset upload, access change            | delete objects added for the run           |
| 4   | Confirm no public alias for the same objects                                                                                                                                                                                                                    | read-only check                        | none                                       |
| 5   | Create cache-disabled Hyperdrive config named `adea-sim-rehearsal` whose origin database is `sim_rehearsal`, user is `sim_host`, and endpoint is the existing Railway proxy; bind it as `SIM_DATABASE` and bind private R2 as `SIM_EXPORT` before Worker deploy | database access, deployment, binding   | delete the Hyperdrive config and Worker    |
| 6   | Use the account's existing `workers.dev` subdomain; no custom DNS record is planned                                                                                                                                                                             | none                                   | delete the Worker                          |
| 7   | Deploy a non-production Adea app whose normal application database binding points to the same isolated `sim_rehearsal` database; set `ADEA_SIM_ORIGIN` to the Worker origin and grant one test workspace/surface allowlist row                                  | isolated app config, entitlement grant | delete the row and rehearsal app resources |
| 8   | Run L1 to L10 through that app and verify authorized launch, private engine delivery, save/reload, and denied replay/expiry/unentitled cases                                                                                                                    | live acceptance                        | evidence kept, resources torn down         |

## Evidence to keep

For each live item: the exact request, the status, the headers that matter (`cache-control`,
cookie attributes, `referrer-policy`), a hash of any body, and the time. No credential, token or
cookie value goes into a record. The denial matrix must show that a denied launch created no code
and that a denied asset request read nothing from storage.

## Teardown and abort

Teardown runs in reverse order and is complete only when each resource is confirmed gone by a
read-only check. The rehearsal aborts at the first unexpected public alias, unexpected cost, or
denied request that served bytes. An abort goes straight to teardown, and nothing is repaired in
place.

`.github/workflows/sim-rehearsal-host.yml` runs the helper tests, generates a synthetic-only
Wrangler config, builds the Worker, and runs Wrangler's local dry-run for a ready pull request,
main push, or manual dispatch. This validation uses no Cloudflare credentials and performs no
deployment. The separate deploy job is available only by explicit manual dispatch on `main`; it
rechecks the live, read-only prerequisites before deploying the named non-production Worker. The
workflow's public smoke check proves the hosted frame responds and an unauthenticated engine request
is denied; it does not qualify authenticated launch, real export delivery, or character save. Those
still require the isolated database and app setup above, the real non-production app origin, and
L1-L10 acceptance.

## Non-production app issuer and shared database

The app issuer and the Worker must use the same physical database. The app route's
`issueConfiguredSimLaunch()` obtains its issuer store from `applicationDatabase()`; that store
writes the one-use launch code and checks membership plus `app.sim_workspace_allowlist`. The
Worker redeems that code and persists the Sim session through its own Postgres adapter. Point the
non-production app's normal database connection (its `HYPERDRIVE` binding on Workers, or
`DATABASE_URL` outside Workers) at this same Railway `sim_rehearsal` database. Do not point a
production app at the rehearsal DB, and do not put the Worker-only `sim_host` credential in the
app. The app needs its normal isolated non-production application database role and its existing
application schema privileges; do not widen `sim_launch_runtime` for issuer reads or writes.

The Worker deployment config uses these exact bindings: `SIM_DATABASE` for the cache-disabled
Hyperdrive connection as `sim_host`; `SIM_EXPORT` for the private R2 bucket; and the
`SIM_ORIGIN`, `SIM_PARENT_ORIGINS`, `SIM_EXPORT_PREFIX`, and `SIM_EXPORT_LOCATION` vars.
The only export accepted for the current mechanics run is pinned to Agent Sim source commit
`c74618b69f6e25b3b4d40d6fd0a929151408ba52`, package version `0.15.26`, and Bun `1.4.4`. Its source
snapshot is checked in at `fixtures/procedural/engine.js`; the CI regression test rebuilds it and
compares the three exported files byte-for-byte with the pinned fixture. Do not generate this export
from Agent Sim main, which now has a different version and therefore different manifests.

The deploy preflight verifies three distinct Hyperdrive IDs and their exact config names,
`sim_rehearsal` database, Railway host/port, runtime role names, and disabled caching: the Sim
Worker's `adea-sim-rehearsal`/`sim_host`, the app Worker's `adea-sim-rehearsal-app`/
`sim_app_runtime`, and its `adea-sim-rehearsal-auth`/`sim_auth_runtime`. Production Hyperdrive IDs,
including case variants, are refused. The R2 prefix must contain exactly `engine.js`, `engine.json`,
and `provenance.json`; deployment downloads those three objects through Wrangler and compares their
byte sizes and SHA-256 digests against the checked-in synthetic fixture, with a 1 MiB total ceiling.
That verifies this fixture's bytes, not any other Sim export or licensed assets.
The non-production app needs `ADEA_SIM_ORIGIN=https://agent-sim-rehearsal.adea-ai.workers.dev`
and its normal database binding pointed to `sim_rehearsal`. The configured parent origin must be
the exact HTTPS origin of that non-production app. If no isolated non-production app DB role or
app deployment exists, that access/deployment must be arranged before authenticated acceptance;
the current app and Worker fixture tests do not supply it.

## Secure launch and save acceptance

The configured `parent_origin` must be the exact HTTPS origin of a separately deployed
non-production Adea app. It must not be `adea.dev`, `octy.ink`, any subdomain of either, a preview
that carries production credentials, or a local test fixture. Set `ADEA_SIM_ORIGIN` only in that
non-production app to the dedicated Worker origin. The Worker receives the exact parent origin in
`SIM_PARENT_ORIGINS`; the deployment generator accepts exactly one parent origin so the post-deploy
smoke check covers the entire configured allowlist. Its frame CSP must list that origin, and the app
iframe must keep its existing restricted sandbox and bridge-origin/nonce checks. Neither service
uses wildcard origins.

The live test must use the ordinary non-production login and app session. It must launch from a real
test workspace after the app resolves a non-temporary authenticated principal, grants that principal
`workspace.read`, and finds the explicit `(workspace, surface)` row in
`app.sim_workspace_allowlist`. Membership by itself is not a grant. The Worker redeems the one-use
code, stores the session in the isolated database, and sets its host-only Secure, HttpOnly,
SameSite=None, Partitioned cookie. Only then may the private R2 reader return the approved engine
entry and dependent assets. The Worker must return no asset bytes for missing, expired, replayed, or
revoked sessions, or for a workspace/surface whose allowlist row was removed. Never stub the
production session, entitlement, or asset gate to make a live test pass.

The end-to-end run is complete only when it proves both positive and negative paths in that real
non-production app: launch the authorized workspace and surface; observe the expected engine files
load from the Worker without a public storage URL; save a character through the existing parent
bridge; reload and confirm the saved character; then verify a replayed/expired launch and a second
workspace without an allowlist row cannot load private bytes or save. Capture status and security
headers plus body hashes, never cookie/code/token values. The current workflow does not perform this
test. It requires the real non-production app origin and auth deployment, migrations `0059` and
`0064` on the disposable database, one test workspace grant, and a provenance-checked private R2
export. Each is a separate rehearsal prerequisite and must be removed during the documented
teardown.

## Disposable auth identity seed

The current auth integration fixture, `scripts/fresh-postgres-acceptance/auth-lifecycle.ts`, proves
verification-required behavior using Better Auth's normal sign-up and verify-email APIs with an
in-memory recording delivery. It creates a random `fresh-…@example.test` identity, so it is not a
fixed rehearsal-account seed. For live mechanics acceptance, use the same API path and recording
delivery against `sim_rehearsal`, with the one allowed address `test@adea.dev`; do not call the
production mail transport or change `emailVerificationRequired`.

Before seeding, read-only checks must confirm the connected database is exactly `sim_rehearsal`,
the configured host is the pinned Railway rehearsal endpoint, and `test@adea.dev` has no row in
`auth."user"` or a live `app.auth_identities` mapping. Abort on any existing row. Create the account
through `createBetterAuthService`/`handleBetterAuthRequest` using a fresh test-only `AUTH_SECRET`,
`createRecordingAuthDelivery()`, and a randomly generated password held only in a mode-600 local
file. Submit `/sign-up/email`, assert the account is initially unverified and the recording delivery
captured exactly one verification token for `test@adea.dev`, then redeem that token through the
ordinary `/verify-email` handler. This uses Better Auth's own password hashing and schema adapter
while preserving verification-required configuration; no direct `emailVerified` update or custom
password-hash implementation is needed. Sign in once through `/sign-in/email` to prove the stored
credential verifies, then discard any issued cookies.

Use the returned Better Auth user ID as `subject` with
`createUserWithAuthIdentity(appDatabase, { identity: { provider: 'better-auth', subject }, profile:
{ displayName: 'Sim rehearsal test' } })` to create the corresponding non-temporary `app.users`
and `app.auth_identities` rows through the existing package mechanism. Grant only the single test
workspace membership and `(workspace, 'hq')` allowlist row needed for hosted mechanics; create other
workspace grants only for explicit negative tests. Never seed or update production accounts.
Afterward verify that the app auth adapter resolves the same Better Auth subject to exactly one
active non-temporary app principal and that its email comes only from the verified provider session.
Keep the password file outside the checkout, never echo it, and remove it after acceptance.

Workspace seeding is a separate operator-only fixture transaction. The restricted app runtime role
cannot create workspaces, memberships, or allowlist entries and must not be widened for the test.
Using the isolated operator connection only, call the existing `createWorkspaceWithOwner` helper
with `{ kind: 'user', userId: appUserId }`, a unique `idempotencyKey`, and the name `Sim rehearsal
test`; it creates the workspace, owner membership, and workspace event. Then call
`grantSimAllowlist(appDatabase, { workspaceId, surface: 'hq' })` once. This leaves exactly one
dedicated workspace, its owner membership, and only its `(workspace_id, 'hq')` grant. Record the
exact generated auth-user ID, app-user ID, workspace ID, membership ID, and new
`auth.verification` row IDs in a local mode-600 teardown record; do not record passwords,
verification tokens, cookies, or session credentials.

Teardown is another narrowly scoped operator transaction. First call
`revokeSimAllowlist(appDatabase, { workspaceId, surface: 'hq' })` to fence new launches and revoke
active sessions; then delete rows by the recorded IDs only, in this order: `app.sim_sessions` and
`app.sim_launch_codes` for the recorded workspace; `app.sim_workspace_allowlist`; the recorded
`app.workspace_memberships` row; the dedicated `app.workspace_events` rows created for this test
workspace; the dedicated `app.workspaces` row; `auth.session` and `auth.account` rows for the
recorded auth-user ID; only the new `auth.verification` rows captured by ID; `app.auth_identities`
for the exact (`better-auth`, auth-user ID, app-user ID) mapping; `app.users` for the app-user ID;
and finally `auth."user"` for the auth-user ID. Confirm all those lookups return no rows, and confirm
no rows for other users or workspaces were changed. Expired/revoked launch and session rows are
still removed; do not leave test authority behind.

This synthetic procedural fixture has `surfaces: {}` and contains no room or character-designer
content. It supports HQ launch/frame/asset mechanics only; it does not qualify the room or character
designers, real visual assets, or save/reload persistence. Those remain unqualified until a permitted
asset export and corresponding app bridge are tested.

## What a clean rehearsal does not prove

It does not authorize production. Production still needs its own decision for each step above,
the counsel answer on the third-party packs if they are to render, and the production database and
hostname choices.

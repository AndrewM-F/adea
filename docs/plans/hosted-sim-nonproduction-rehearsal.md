# Hosted Agent Sim: non-production rehearsal plan

Status: deployment path prepared; live qualification remains pending. Read-only inventory on
2026-10-30 found existing scratch resources: empty Cloudflare R2 bucket `adea-sim-rehearsal` (no
custom domain and its managed public domain is disabled), plus Railway project `adea-sim-rehearsal`,
environment `rehearsal-7d`, and a live PostgreSQL service. That Railway environment is not marked
ephemeral and has a 5 GB volume, so its name is not a TTL guarantee. No Sim Worker or Hyperdrive
configuration exists, and no application-origin variable points at a Sim host. No resource was
created or changed during this inventory. The deploy workflow is manual, defaults to validation
only, refuses production embedding origins, verifies the dedicated Hyperdrive has query caching
disabled, checks the bucket still has no public alias, and refuses to deploy while the export
prefix is empty. The Railway rehearsal database already has a public TCP proxy; the deploy
preflight pins Hyperdrive to that existing endpoint, the `adea-sim-rehearsal` database, and the
`sim_host` login, and will not create or widen network exposure. These are configuration
identity checks only; they do not prove the PostgreSQL role's grants, which must be qualified on
the isolated database before live launch/save acceptance.

The existing resources may be reused for rehearsal after their isolation, cost and teardown window
are confirmed. The existing Hyperdrive configurations in the Adea app account target the live app
databases and must not be reused. Creating the least-privilege database role and a cache-disabled
Hyperdrive connection requires the exact scoped credential and connection actions to be approved
before they are performed.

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
- A named teardown owner and a time limit, set before the first step.

## Preconditions (all source work, no live step)

1. The inert Worker entry exists and fails closed with no composition.
2. The allowlist policy exists with its lookup port.
3. The private reader withholds the third-party prefixes.
4. The export layout has been compared with the provenance record, so no withheld pack reaches the
   scratch location by another path.

## Steps, in order, each separately authorized

| #   | Step                                                                                                                                                            | Gated as                             | Teardown                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------- |
| 1   | Confirm the existing Railway rehearsal DB is disposable, apply migrations `0059` and `0064` only there                                                          | schema change, scratch only          | drop the database or restore its pre-run state |
| 2   | Create `sim_host` with `SELECT` on `app.sim_workspace_allowlist`, `SELECT`/`UPDATE` on `app.sim_launch_codes`, and `SELECT`/`INSERT` on `app.sim_sessions` only | credential                           | drop the role                                  |
| 3   | Confirm the existing R2 rehearsal bucket contents and ACL; upload only the approved Adea-owned export                                                           | asset upload, access change          | delete objects added for the run               |
| 4   | Confirm no public alias for the same objects                                                                                                                    | read-only check                      | none                                           |
| 5   | Create a cache-disabled Hyperdrive config, then deploy the Worker with the bindings from steps 1 to 3                                                           | database access, deployment, binding | delete the Hyperdrive config and Worker        |
| 6   | Use the account's existing `workers.dev` subdomain; no custom DNS record is planned                                                                             | none                                 | delete the Worker                              |
| 7   | Add one test workspace row to the allowlist and set `ADEA_SIM_ORIGIN` on a non-production app                                                                   | entitlement grant, configuration     | delete the row, unset the variable             |
| 8   | Run L1 to L10                                                                                                                                                   | live acceptance                      | evidence kept, resources torn down             |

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
L1–L10 acceptance.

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

## What a clean rehearsal does not prove

It does not authorize production. Production still needs its own decision for each step above,
the counsel answer on the third-party packs if they are to render, and the production database and
hostname choices.

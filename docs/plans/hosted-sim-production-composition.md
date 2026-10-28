# Hosted Sim production composition: source wiring and live prerequisites

The Adea launch route now wires to the approved issuer composition when
`ADEA_SIM_ORIGIN` is a valid HTTPS origin. The HTTP boundary rejects foreign origins
and malformed bodies before loading application database adapters. For an admitted
request, the composition resolves the existing authenticated principal, checks
`workspace.read`, and consults the deny-by-default per-workspace/surface allowlist
before issuing a code. An absent or invalid frame origin stays
`unavailable/not_configured` without opening the database. Browser acceptance uses
disposable in-memory stores and authority; it does not target the app database.

This is source wiring only. Migrations 0059 and 0064 remain unapplied, no test row
has been granted, and no separate Sim host or asset binding exists. No live
authority or deployment is established.

## Entitlement authority

The source policy is a deny-by-default per-workspace/surface allowlist, implemented
by `createSimAllowlistPolicy` over the database lookup. The app route composes it
with `resolveWorkspacePrincipal(request, { createTemporary: false })` and
`authorizeWorkspace(principal, 'workspace.read', workspaceId)`. Only the explicit
allowlist row can entitle; official origin, desktop distribution, possession of the
app, and a client platform hint do not. Missing rows deny, and lookup failures stay
unavailable. The browser tests inject synthetic principals, policies, and stores;
they never read or write live grant state.

## Durable storage

The source uses the existing app database for the issuer's launch-code stores and
allowlist lookup, and the host's session/redeeming stores. Migrations 0059 and
0064 remain unapplied to persistent databases; no schema or access change has been
made. The live rehearsal still requires an explicitly authorized nonproduction
target and the required records. The stores implement:

- `SimLaunchCodeStore.issue`: short-lived opaque code binding to bridge nonce,
  exact Sim origin, surface, and expiry.
- `SimLaunchCodeStore.redeem`: atomic single-use consumption, including competing
  hosts and invalid/replayed/expired presentations. An in-process map or a
  read-then-delete sequence is insufficient.
- `SimSessionStore.save` and the host's session lookup: persistent Sim-only
  surface/expiry records shared by the authorized host replicas, with bounded
  cleanup and the agreed revocation policy.
- Private export reads: a named private asset location accessible only through
  the session gate, including entry/surface binding and no public storage alias.

The app database adapter provides transactional code redemption and session lookup.
Using any persistent database for rehearsal still requires the exact target,
schema, access, and lifecycle to be approved. No database, migration, binding, or
credential has been created or applied by this source change.

## Approved isolated runtime policy repair

The actual private engine uses Three.js embedded GLB textures. Its image-bitmap
loader fetches same-document `blob:` URLs. On 2026-10-18 the user explicitly
approved `connect-src 'self' blob:` on the separate Sim document. The host now
uses that exact directive. All other directives, exact parent origins, cookie
host separation, session/private asset gates, and script restrictions stay as
implemented and are covered by a regression. No external hostname is added.
Private engine portal prefetch stays on the current origin. This source repair
does not authorize any live rollout or broader policy change.

## Live rollout authorization

Before a live run, name the approved private host and asset/storage targets,
approve the entitlement composition, and authorize the exact deployment,
hostname/DNS, binding, schema/access, or credential actions that are necessary.
New credentials/access, paid changes, security changes, releases, production
deployment, and infrastructure mutation remain excluded until explicitly
authorized. Existing published installers remain unchanged.

Root owns source review, readiness, and merge for Adea #1448 and private AgentSim
#111. Both remain drafts with auto-merge off. Local browser and unsigned package
evidence must not be described as live rollout completion.

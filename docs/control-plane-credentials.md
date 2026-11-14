# Control Plane request credentials

Adea authenticates every Control Plane request with a short-lived Ed25519
service JWT that it signs itself, scoped to exactly the Adea workspace (and
project) the request is for. This is the Adea half of
[ADR 0013](decisions/0013-control-plane-workspace-mapping.md). This page covers
how the mapping and signer work, and the owner runbook for provisioning,
verifying, rotating and finally removing the static-token fallback.

The production signer was provisioned on 2026-10-06 with key id
`adea-web-signer-2026-10`, and the static-token fallback has since been
removed from the code (step 6). Run the commands below only as the owner,
against the environment you mean to change.

## Contract 4 consumer boundary

The SDK administration, marketplace, project-state, Dev launch decision and local
lead relay requests now use public contract 4.0. The desktop local provider-key,
decision and Pi-session producers use the same outer version. Runtime gateway protocol 1.17.0
retains the buffered device-sync APIs used here. Runtime discovery accepts only
machine-owned `local_device` connections (`managed_local` or `external_local`);
the pinned SDK rejects retired cloud/remote-host vocabulary before projection.
Major-3 SDK responses fail closed rather than silently falling back. The separate
execution-event delivery and lead event-page schema remain version 1; these are
not public request-envelope versions. Signing claims, scopes and credential
storage are unchanged. Deploy these consumers only against a Control Plane and
local Pi hosts supporting contract 4; no production deployment is performed by
this source migration.

The desktop build now pins `workspace-v8.0.0`, built from Control Plane commit
`696b1853a7a0ff54b7598dc6ba7c92b2fd206d6c`. Its published bundle has SHA-256
`19baed98faec0537dd1a1052abf671936f13b1ecdf3cd8990b9e06c548f7c1a0`;
[release metadata](https://adea.dev/releases/control-plane/workspace-v8.0.0/release.json)
and [qualification](https://adea.dev/releases/control-plane/workspace-v8.0.0/qualification.json)
record the source, toolchain and tests. The standalone bundle accepts signed
contract-4 session reads through SDK4. This verifies the published JavaScript
host, not native desktop installation or production backend readiness. The local
build has recorded hashes, not a GitHub OIDC provenance attestation.

## How it works

- **Mapping.** Each workspace has `workspaces.control_plane_workspace_id`
  (`wsp_…`) and each project `projects.control_plane_project_id` (`prj_…`):
  prefixed ULIDs in the Control Plane grammar
  `^(wsp|prj|tsk|agt)_[0-9A-HJKMNP-TV-Z]{26}$`, unique, never reused, never
  derived from the Adea UUID. `createWorkspaceWithOwner` and `createProject`
  mint them (`packages/db/src/control-plane-identifiers.ts`). Migration
  `0033_control-plane-scopes` adds `app.control_plane_identifier(prefix)` as
  the column default. Adding a column with a volatile default makes
  PostgreSQL evaluate it once per existing row, so the migration backfills
  every existing row with its own value: a 48-bit millisecond timestamp plus
  80 random bits from `gen_random_uuid()`. The same default covers any insert
  path that does not mint, including the previous Worker during the
  expand-only rollout.
- **Signer.** `apps/web/src/server/control-plane-credential.ts` signs one JWT
  per request:
  - header `{alg: "EdDSA", kid: <key id>, typ: "JWT"}`;
  - claims `audience: "control-plane"`;
  - a unique `credentialId` (`adea-web:<uuid>`);
  - `credentialKind: "service"`;
  - `issuedAt` and an `expiresAt` two minutes later (five minutes at most);
  - `issuer`;
  - `keyId` (equal to `kid`);
  - `principalId: "svc_agent-hq"`;
  - `workspaceIds: [<mapped wsp_>]`;
  - `projectIds: [<mapped prj_>]`, or `[]` for workspace routes;
  - only the scopes the route needs.

  | Call                                   | Scopes                     | `projectIds` |
  | -------------------------------------- | -------------------------- | ------------ |
  | Marketplace catalog, installation get  | `marketplace:read`         | `[]`         |
  | Marketplace install, install-plan      | `marketplace:install`      | `[]`         |
  | Marketplace installation uninstall     | `marketplace:uninstall`    | `[]`         |
  | Project-state initialization           | `project-state:initialize` | `[<prj_>]`   |
  | Workspace skills and profiles: list    | `catalog:read`             | `[]`         |
  | Exact Agent profile/version inspection | `catalog:read`             | `[]`         |
  | Agent profile approval/resolution      | `profile:resolve`          | `[]`         |
  | Workspace skill publish                | `catalog:publish`          | `[]`         |
  | Skill/profile deprecate, revoke        | `catalog:manage`           | `[]`         |

  The Control Plane trusted keys (`CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS`)
  carry only `keyId` and `publicKey`; they do not restrict scopes. Each route
  checks the scopes the signed claims carry, so adding a scope here needs no
  Control Plane configuration change.

- **Project state.** Creating an Adea project initializes revision 0 of its
  Control Plane project state (`POST /v1/project-states/initialize`) so cloud
  executions for the project can validate
  (`apps/web/src/server/control-plane-project-state.ts`). It runs after the
  project row commits and after the response, through the Worker's
  `waitUntil`, in its own request scope and with a five-second timeout, so it
  never fails or delays project creation. The envelope names the mapped
  `wsp_` and `prj_`, the payload is `{}` with the SHA-256 of `{}` as its
  hash, and the idempotency key is `project-state-init:<prj_>`, fixed per
  project, so every retry replays the original. A `200` and
  `409 PROJECT_STATE_ALREADY_INITIALIZED` both count as initialized; any other
  outcome logs one `control_plane.project_state.initialize_failed` line
  (project id, status, Control Plane error code; never the credential) and is
  swallowed. `ensureControlPlaneProjectState` is the lazy path: a future
  project-scoped Control Plane call awaits it first, so a project whose
  initialization failed, or that predates this change, is initialized on
  first use. No project-scoped call exists yet.

- **Workspace Skills.** The catalog routes (Workspace settings › Skills)
  speak contract major 4 (`/v1/catalog/{skills,profiles}/*`) and, like every
  Control Plane route, run only under a signed credential for the caller's
  own mapped workspace. Any member may read; publish, deprecate and revoke
  need `workspace.update` (owners and admins). Proxy failures log one
  `control_plane.admin.failed` line with the operation, status, a sanitized
  code and the request id — never a body. The hosted Control Plane composes
  no workspace catalog or profile resolver, so these routes, Agent profile
  pin admission and the per-read Agent profile availability check answer
  `503 CONTROL_PLANE_UNAVAILABLE` (or `unavailable`) without a round trip
  unless the deployment sets `CONTROL_PLANE_WORKSPACE_CATALOG=enabled` for a
  Control Plane that serves them. The device lead pin never needs the
  catalog.
- **Provider keys never reach a hosted Control Plane.** Model provider API
  keys (Workspace settings › Connections › Providers) live only in the
  vault of the Pi host on the workspace's machine. No Adea web route accepts
  one: the desktop app on that machine answers every
  `/api/workspaces/{id}/provider-keys` call itself against the loopback host
  (`apps/desktop/shell/src/pi-device/local-credentials.ts`), signed by the
  machine's local service key, and asks the cloud only whether the caller may
  manage the workspace. A provider the host cannot use is refused, never
  forwarded.

  The administration hop uses the published `@adea-ai/sdk` **4.0.0** and
  `@adea-ai/contracts` **4.0.0**, pinned exactly in the web manifest and Bun
  lockfile. The SDK owns request and response validation and contract-version
  compatibility. The repository pins Node 24.22.2 to meet both packages' runtime
  requirement. Adea also verifies response request/trace identity, sends
  both correlation headers, refuses redirects, and bounds each hop to five
  seconds. An incompatible, malformed, or miscorrelated response is unavailable;
  upstream error text and validation details never reach clients or logs.
  `CONTROL_PLANE_ORIGIN` is a root origin without credentials, path, query,
  or fragment. HTTPS is required, with loopback HTTP allowed only outside
  production. The SDK and its runtime schemas are blocked from browser bundles.
  These pins cover administration today; execution submission, Local IPC,
  and remote relay integration remain M11 work.

- **Marketplace.** The proxy sets both the envelope `workspaceId` and the
  nested `workspaceIdentity.workspaceId` to the active workspace's mapped
  `wsp_`. Each workspace therefore has its own installations and idempotency
  namespace. The Control Plane keys installs by (workspace, key), and the
  install-plan key hashes the scoped payload.
- **No fallback.** There is no static-token path. A deployment without
  `CONTROL_PLANE_SIGNING_KEY` has no Control Plane credential: marketplace
  and Skills requests fail closed with
  `503 CONTROL_PLANE_UNAVAILABLE` without calling the Control Plane, and
  project-state initialization is skipped with a
  `control_plane.project_state.initialize_skipped` debug line (the lazy path
  initializes the project once a key is bound). If the key is set but the key
  id, issuer, key format or workspace mapping is invalid, requests fail
  closed the same way. `CONTROL_PLANE_SERVICE_TOKEN` and
  `CONTROL_PLANE_SCOPE_WORKSPACE_ID` are no longer read.

| Name                           | Kind                   | Value                                                              |
| ------------------------------ | ---------------------- | ------------------------------------------------------------------ |
| `CONTROL_PLANE_SIGNING_KEY`    | Secret (Secrets Store) | Ed25519 private key, PKCS#8 PEM or private JWK                     |
| `CONTROL_PLANE_SIGNING_KEY_ID` | Text binding           | Key id, `^[A-Za-z0-9._:-]{1,128}$`, e.g. `adea-web-signer-2026-10` |
| `CONTROL_PLANE_SIGNING_ISSUER` | Text binding           | Exactly the Control Plane's `CONTROL_PLANE_SERVICE_AUTH_ISSUER`    |

All three are in the client-bundle denylist (`apps/web/start/client-policy.mjs`).

## Provisioning runbook

### Provision and rotate the signer

Use a fresh Ed25519 key pair and a unique key ID. The production cutover uses
`octy-web-signer-2026-10-30`. Generate and transfer the private key only inside a
protected execution environment; never print it or put it in command arguments,
Git, chat or logs. The Worker accepts PKCS8 PEM or a private JWK.

Store the private key as the `octy-web` script secret
`CONTROL_PLANE_SIGNING_KEY`. Its `bindings.secret()` declaration in
`apps/web/cloudflare.config.ts` is required to preserve it during cf deployments.
The key ID and issuer are public variables mirrored in `wrangler.jsonc`.

Control Plane's Railway `CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS` contains the
matching key ID and base64url raw Ed25519 public key. Preserve unrelated trusted
keys. Replace only the explicitly approved retired signer. Keep
`CONTROL_PLANE_SERVICE_AUTH_ISSUER` and the Worker's signing issuer equal.
The current maintenance-window cutover does not require dual-key compatibility.

Deploy the coordinated configurations, then verify a fresh workspace-scoped
request to `/v1/authentication/verify`, a real marketplace operation, and rejection
of the retired signer. Check that the envelope workspace matches the signed
workspace and that the route requires the intended scopes. A successful deployment
alone is not authentication acceptance.

Follow [the production credential rotation checklist](production-credential-rotation.md)
for database/session/email coordination and evidence. Revoke an individual
credential through `CONTROL_PLANE_SERVICE_AUTH_REVOKED_CREDENTIAL_IDS`; revoke a
signer by removing its public key. Never remove an unrelated key or erase the
shared secret store as part of a signer rotation.

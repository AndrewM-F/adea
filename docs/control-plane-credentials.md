# Control Plane request credentials

Adea authenticates every Control Plane request with a short-lived Ed25519
service JWT that it signs itself, scoped to exactly the Adea workspace (and
project) the request is for. This is the Adea half of
[ADR 0013](https://adea.dev/docs/decisions/adea/adr-045-control-plane-workspace-mapping/). This page covers
how the mapping and signer work, and the owner runbook for provisioning,
verifying and rotating the signer.

The production signer's key id is `octy-web-signer-2026-10-30`
(`CONTROL_PLANE_SIGNING_KEY_ID` in `apps/web/cloudflare.config.ts`). There is no
static-token fallback. Run the commands below only as the owner,
against the environment you mean to change.

## Contract 4 consumer boundary

The SDK administration, marketplace, project-state, Dev launch decision and local
lead relay requests now use public contract 4.0. The desktop local decision
producer uses the same outer version. Runtime discovery accepts only
machine-owned `local_device` connections (`managed_local` or `external_local`);
the pinned SDK rejects retired cloud/remote-host vocabulary before projection.
Major-3 SDK responses fail closed rather than silently falling back. The separate
execution-event delivery and lead event-page schema remain version 1; these are
not public request-envelope versions. Signing claims, scopes and credential
storage are unchanged. Deploy these consumers only against a Control Plane and
local Pi hosts supporting contract 4; no production deployment is performed by
this source migration.

The desktop build pins one published Pi host bundle by release and SHA-256 in
`apps/desktop/shell/src/pi-device/pi-host-pin.json`. The pin identifies the
JavaScript host only. It says nothing about native desktop installation or
production backend readiness.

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

  | Call                                        | Scopes                     | `projectIds` |
  | ------------------------------------------- | -------------------------- | ------------ |
  | Marketplace catalog, installation get, list | `marketplace:read`         | `[]`         |
  | Marketplace install                         | `marketplace:install`      | `[]`         |
  | Marketplace installation uninstall          | `marketplace:uninstall`    | `[]`         |
  | Project-state initialization                | `project-state:initialize` | `[<prj_>]`   |

  The Control Plane trusted keys (`CONTROL_PLANE_SERVICE_AUTH_TRUSTED_KEYS`)
  carry only `keyId` and `publicKey`; they do not restrict scopes. Each route
  checks the scopes the signed claims carry, so adding a scope here needs no
  Control Plane configuration change.

- **Project state.** After a project is created, Adea attempts to initialize its mapped
  Control Plane project state without delaying the response. The request uses a fixed per-project
  idempotency key, a scoped credential, and a five-second timeout. Deployments that do not compose
  the initialization service cannot complete this step; failures are logged without credentials
  and do not fail project creation. The lazy initialization path remains available for a future
  project-scoped call.
- **Local-only Control Plane routes.** The hosted Control Plane does not
  mount the workspace catalog (`/v1/catalog/*`), profile resolution
  (`/v1/profiles/resolve`) or the
  credential vault (`/v1/credentials/*`); it answers `404 NOT_FOUND`. Only a
  Local Control Plane (pi-host) serves them, so Adea web calls none of them.
  The only Agent profile pin Adea admits is the built-in device lead pin,
  which the user's own Pi host publishes; any other pin is refused with
  `503 CONTROL_PLANE_UNAVAILABLE` and reads as `unavailable`.
- **Device sync readers.** The sync worker forwards `log/checkpoint`,
  `log/checkpoint/register` (from the keyring's primary key only, else
  `403 SYNC_AUTHOR_NOT_PRIMARY`) and `log/ack`, naming the verified caller
  as `readerKeyId` on the checkpoint read and the acknowledgement. It names
  the reader on `log/read` too only when the deployment sets
  `DEVICE_SYNC_READER_KEY_ID=enabled`: a Control Plane from before log
  compaction (CP !84) refuses the field there and every pull would fail.
  Leave it unset until that Control Plane is deployed.
- **Provider keys never reach Adea or a Control Plane.** Model provider API
  keys (Settings › Machines › Providers) are saved in Pi Roam's own store on
  the computer they are typed on. No Adea web route accepts one, and the
  window's other devices can neither read nor change them.
- **Automations stay on the machine (adea#400; Workflows until adea#445).**
  Settings › Machines › Octy › Automations lists, saves, approves, runs and
  cancels the workspace's own automations on the Pi host of the machine it is
  opened on (`apps/desktop/shell/src/pi-device/local-automations.ts`, bridge
  command `automations`; the pre-rename `user_workflows` is still answered
  for one release). Until the Control Plane's own rename ships, the host is
  still asked by its `user-workflow.*` operations and `/v1/user-workflows/*`
  routes (TODO(#445) at each call). The shell builds every envelope itself:
  caller, the paired `wsp_` workspace, request, command and idempotency ids,
  and the canonical payload hash. It signs each call with the machine's local
  service key for the one scope that operation needs (`user-workflow:read`,
  `:write`, `:approve` or `:run`). Ids and cursors are checked before
  anything leaves. A refusal reaches the window as its diagnostic code only.
  A host from before the capability (control-plane !556) answers the list
  route with 404, and the section stays hidden there. Unattended schedule
  runs need the person's approval of that exact version, and the Control
  Plane enforces that.

  The administration hop uses the published `@adea-ai/sdk` and
  `@adea-ai/contracts`, pinned exactly in `apps/web/package.json` and the Bun lockfile. The SDK owns request and response validation and contract-version
  compatibility. Adea also verifies response request/trace identity, sends
  both correlation headers, refuses redirects, and bounds each hop to five
  seconds. An incompatible, malformed, or miscorrelated response is unavailable;
  upstream error text and validation details never reach clients or logs.
  `CONTROL_PLANE_ORIGIN` is a root origin without credentials, path, query,
  or fragment. Production requires HTTPS, or plain HTTP to a `.railway.internal`
  host when the Worker has the `CONTROL_PLANE_API` Workers VPC service binding,
  which then carries every request for that host over the private tunnel
  (`apps/web/src/server/control-plane-transport.ts`). Without the binding such an
  origin fails closed. Loopback HTTP is allowed only outside production. The SDK
  and its runtime schemas are blocked from browser bundles.
  These pins cover administration today; execution submission, Local IPC,
  and remote relay integration remain M11 work.

- **Marketplace.** The proxy sets both the envelope `workspaceId` and the
  nested `workspaceIdentity.workspaceId` to the active workspace's mapped
  `wsp_`. Each workspace therefore has its own installations and idempotency
  namespace. The Control Plane keys installs by (workspace, key).
- **No fallback.** There is no static-token path. A deployment without
  `CONTROL_PLANE_SIGNING_KEY` has no Control Plane credential: marketplace,
  discovery and device sync requests fail closed with
  `503 CONTROL_PLANE_UNAVAILABLE` without calling the Control Plane. If the key is set but the key
  id, issuer, key format or workspace mapping is invalid, requests fail
  closed the same way. `CONTROL_PLANE_SERVICE_TOKEN` and
  `CONTROL_PLANE_SCOPE_WORKSPACE_ID` are no longer read.

| Name                           | Kind                   | Value                                                                 |
| ------------------------------ | ---------------------- | --------------------------------------------------------------------- |
| `CONTROL_PLANE_SIGNING_KEY`    | Secret (Secrets Store) | Ed25519 private key, PKCS#8 PEM or private JWK                        |
| `CONTROL_PLANE_SIGNING_KEY_ID` | Text binding           | Key id, `^[A-Za-z0-9._:-]{1,128}$`, e.g. `octy-web-signer-2026-10-30` |
| `CONTROL_PLANE_SIGNING_ISSUER` | Text binding           | Exactly the Control Plane's `CONTROL_PLANE_SERVICE_AUTH_ISSUER`       |

Workspace-paid Roam chats are off unless all five of these are set. They hold no secret:

| Name                          | Value                                                              |
| ----------------------------- | ------------------------------------------------------------------ |
| `ROAM_SPENDING_ORIGIN`        | Root HTTPS origin of the Control Plane that pays for Roam chats    |
| `ROAM_SPENDING_ISSUER`        | `product.issuer` of that host's `roam-spending/policy.json`        |
| `ROAM_SPENDING_KEY_ID`        | `product.keyId` of the same file                                   |
| `ROAM_SPENDING_PUBLIC_KEY`    | Raw Ed25519 public key of its `product-signing-key.pem`, base64url |
| `ROAM_SPENDING_WORKSPACE_IDS` | The `wsp_` ids it may ask about and pay for, separated by commas   |

With them, a member with `runtime.invoke` gets a ticket of a few minutes from
`POST /api/v1/workspaces/{id}/roam-spending/ticket`. Each person has one allowance in a workspace for
each UTC day, on all their computers together. The `chat` amounts and lifetime in that host's
`roam-spending/policy.json` set its size; Adea's server names the day, so a caller can't open a second
one. Control Plane asks
`POST /api/v1/roam-spending/person` whether the person still holds `runtime.invoke`, before each paid
request. The answer is yes or no and nothing else.

The desktop uses such a ticket for that workspace's chats. Pi Roam then gets the workspace's model as
its only one in that workspace's
place: the person's own providers are turned off there and stay on in their own workspace. The model's
key never leaves that host. Windows is left out until Roam has been checked reading the ticket there.

A workspace may have its agents ask before a tool runs on somebody's computer. In that host's
`roam-spending/policy.json`, its entry then has `tools`:

```json
"tools": { "default": "run", "tools": { "bash": "ask", "write": "ask", "edit": "ask" } }
```

Each rule is `run`, `ask` or `refuse`, by the tool's name in Roam. Without `tools`, every tool runs.
`codemode` runs scripts that call the other tools, so it gets the strictest of all rules unless it is
named. The endpoint holds the model's answer back until the rule or the person allows it, so a
computer never learns of a call that was refused. ADEA shows the question in the chat, reads it from
`GET /api/v1/workspaces/{id}/roam-spending/tool-approvals` and sends the answer there with `POST`.
Only the person whose chat it is can answer, within an hour. These requests use the scope
`model-endpoint:approve-tool`, never the ticket, which the agent's own computer holds.

All three signing values are in the client-bundle denylist (`apps/web/start/client-policy.ts`).

## Provisioning runbook

### Provision and rotate the signer

Use a fresh Ed25519 key pair and a unique key ID. Generate and transfer the private key only inside a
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

Deploy the coordinated configurations, then verify a fresh workspace-scoped
request to `/v1/authentication/verify`, a real marketplace operation, and rejection
of the retired signer. Check that the envelope workspace matches the signed
workspace and that the route requires the intended scopes. A successful deployment
alone is not authentication acceptance.

Revoke an individual
credential through `CONTROL_PLANE_SERVICE_AUTH_REVOKED_CREDENTIAL_IDS`; revoke a
signer by removing its public key. Never remove an unrelated key or erase the
shared secret store as part of a signer rotation.

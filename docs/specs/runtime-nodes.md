# Spec: runtime nodes

How Adea knows which machines belong to a workspace, and how those machines prove
it. This page is the contract to read before touching
`packages/db/src/runtime-nodes.ts`, `packages/db/src/schema/runtime-nodes.ts`,
`apps/web/src/server/runtime-node-{proof,request}.ts`, or the runtime node routes
under `apps/web/src/start/routes/api/v1/workspaces/$workspaceId/runtime-nodes/`.

**Changelog discipline:** a change to the behaviour described here lands in the
same commit as the update to this page (see [CONTRIBUTING.md](../../CONTRIBUTING.md)).

## Scope

This page describes **identity**: registering a node, proving it is alive,
rotating its keys, revoking it, and accepting its signed retention receipts.
It is the substrate every machine's durable Pi agent builds on, Adea Desktop or
Adea Server (`adea serve`) on the user's own server (#188, `docs/specs/adea-cli.md`). Execution acceptance belongs to the host: this subsystem does not
decrypt content or make a machine run anything.

A registered node has no user session or cookie. Its signing key authenticates
only its own liveness and receipts; every request that registers, rotates, or revokes one is
authorized as a _user_ who holds `runtime.invoke` on the workspace (owner or
admin, see `packages/types/src/index.ts`). This is what keeps a compromised
node's key from granting itself user, administration, execution or history authority.

## Two kinds, two key classes

Every machine registers as `runtime_nodes.kind = 'local_device'`, Adea Desktop and
Adea Server alike: each pairs from its own signed-in session. Each says which in its trust
metadata (`{ install: 'desktop' | 'server' }`) beside `softwareVersion`; the inventory projection
keeps only that `install` field from the metadata, and older nodes send none. The kind is
carried on every challenge and signed into pairing messages, and the API refuses
any other kind. The self-hosted server registration (`remote_host` with a
one-time exchange credential) is removed; the database enum value and the
`runtime_node_exchange_credentials` table go with migration 0076, which deletes
the remaining remote_host nodes, their attempts, cleanup receipts and stored
artifacts (with their message references), and every
exchange credential first.

Every node holds exactly two keys, and the classes are not interchangeable:

| Role                 | Algorithm | Purpose                                                |
| -------------------- | --------- | ------------------------------------------------------ |
| `signing`            | `ed25519` | Proves identity and liveness; signs retention receipts |
| `command_encryption` | `x25519`  | Receives encrypted command material; never signs       |

The role/algorithm pair is enforced twice, because the cost of a confused
signing key is a node that can be impersonated:

- `assertKeyRoleMatchesAlgorithm` refuses the pair in the repository, and
- `runtime_node_keys_role_algorithm_match` refuses it in the database for any
  writer that bypasses the repository.

Keys are stored as **public material only**, with a fingerprint of
`sha256(raw-key-bytes).base64url` (`fingerprintOf`). The fingerprint is what
identifies a key across restarts: it is stable, it is safe to log and publish,
and resuming a device looks up the active signing key by it. Key material is
versioned per role (`key_version`, unique per node+role), and a key row is
either active or carries `retired_at`; a node never has two active signing
keys.

## Pairing

Pairing is a signed exchange in three steps:

1. **Open a challenge** (`POST .../runtime-nodes`). An owner or admin asks for a
   pairing challenge for a kind. The server stores a random 64-character nonce
   with the challenge's purpose (`pair`), kind, and workspace, and returns
   `{ challengeId, expiresAt, nonce }`. The kind is the challenge's audience.
2. **Sign the challenge.** The node signs the canonical message for its purpose
   (`runtimeNodeProofMessage`):

   ```text
   adea-runtime-node-pairing:v1:<kind>:<workspaceId>:<challengeId>:<nonce>
   adea-runtime-node-rotation:v1:<runtimeNodeId>:<challengeId>:<nonce>
   adea-runtime-node-rotation-approval:v1:<runtimeNodeId>:<challengeId>:<nonce>:<signingFingerprint>:<encryptionFingerprint>
   adea-runtime-node-proof:v1:<runtimeNodeId>:<challengeId>:<nonce>
   ```

   Binding kind, workspace, node, challenge, and nonce is what stops a captured
   signature from being replayed against a different node, workspace, or
   purpose; the version prefix is what will let the message change shape later
   without ambiguity. The exact bytes are built in one place so both sides read
   the same source.

3. **Register** (`POST .../runtime-nodes/pair`). The route verifies the signature
   against the **presented** signing key _before_ any state changes, then records
   the node, its keys, and a `runtime_node.paired` event in one transaction.

Verification happens first on purpose: a proof that does not verify must not
burn a challenge. A refused pairing leaves the
challenge usable, which is what lets a transient client bug be retried without
re-opening a challenge.

**Resume, not duplicate.** Registering an _active signing fingerprint_ that the
workspace already knows resumes that node: the same node id and keys, refreshed
verification timestamps, and a `runtime_node.proof_accepted` event rather than a
second identity. A different signing key in the same workspace is a different
node, which is how a second laptop stays distinguishable. A revoked node refuses
to resume and must be paired deliberately as a new identity.

**A member without `runtime.invoke`** who pairs a machine for their own group turns may own
`GROUP_MEMBER_MACHINE_LIMIT` paired nodes in a workspace; one more is refused with 409 `conflict`.
Resuming a paired node is never refused by the limit, and a revoked node no longer counts.

**A phone or browser pairs as a device of the account, not as a runtime node.** A machine that
approves devices shows a QR code in Settings › Machines. It holds a link to `/machines/pair` on the
Octy site whose fragment carries the workspace id, the workspace code (the fingerprint of its first
machine's key) and an expiry of 10 minutes (`packages/types/src/phone-pairing.ts`). It holds no
secret: a scanned link only lets the browser check that it asks the right workspace, and the same
code can be typed instead. The browser makes its own relay key and asks for approval. It trusts the
workspace's keyring only when that keyring's first fingerprint equals the scanned or typed code, and
a machine still has to approve the browser after comparing its code. An expired, foreign or altered
link is refused before any request.

**Challenges are single-use and short-lived.** Consumption is atomic; an
`UPDATE ... WHERE consumed_at IS NULL` that refuses a second consumer even under
concurrency, and is bound to purpose, kind, and (where the purpose names one)
the runtime node. A pairing challenge is good for 10 minutes; rotation and
liveness challenges for 2. Expired, consumed, mismatched, and unknown
challenges are refused with distinct codes so a client can tell "retry with a
new challenge" from "you are doing the wrong thing", while a _foreign_ or
missing node always gets the same generic answer so a caller cannot probe for
another workspace's hosts.

## Rotation and revocation

**Rotation verifies the replacement before retiring the old key**
(`rotateRuntimeNodeKeys`): the new keys are inserted and marked verified, and
only then are the previous keys retired. A failed or interrupted rotation
leaves the old key working, so a node can always be recovered with the key it
still holds.

A rotation carries two signatures over one challenge, and both must verify:

- `signature`, the rotation message signed by the key the node _presents as its
  new signing key_: the replacement proves possession of itself.
- `currentKeySignature`, the rotation-approval message signed by the node's
  _current_ signing key. It names the fingerprints of both keys that take over,
  so the approval covers those keys and no others.

The current key is checked again under the node's row lock
(`approvedByFingerprint`), so a key another rotation has just retired approves
nothing. A user's session alone never replaces a node's keys: a node that has
lost its signing key is revoked and paired again as a new identity. No shipped
client rotates keys yet.

**Rotation is per role.** A rotation that presents the current signing key
makes both signatures with it and replaces only the command-encryption key; that key's version
increments and the node's identity is unchanged. That path exists because an
X25519 key can be replaced without re-establishing who the node is, and it is
why the signing-key version is the field to compare when asking "did the
identity key change?".

**Revocation is a state change, not a delete** (`revokeRuntimeNode`): the node
keeps its identity, keys, and history, gains `revoked_at` plus a reason, and
stops being eligible. `requireEligibleRuntimeNode` is the gate every future
command, relay, or scheduling path must call: it requires an existing,
non-revoked node with a verified active signing key and returns that key's
fingerprint for audit. A revoked node is also refused a new challenge, so a
stale client cannot keep proving liveness for something the workspace has
disowned.

**Leaving a workspace revokes too** (`revokeMemberGrants`): removing a membership
revokes every machine that person paired in that workspace, and deleting an
account revokes every machine it paired anywhere, each in the same transaction
and with a `runtime_node.revoked` event per node. Unused pairing challenges the
person opened go with them, and a pairing already in flight is waited for, so its
node is revoked as well. A person who joins again pairs the machine again.

**Forgetting is a hidden revocation, not a delete** (`forgetRuntimeNode`,
`POST .../runtime-nodes/:id/forget`, same `runtime.invoke` permission as revoke):
a node that is still paired is revoked first in the same transaction, with the
same `runtime_node.revoked` event and the same end of its relay socket, then
`forgotten_at` is set and a `runtime_node.forgotten` event is appended. The
product list (`GET .../runtime-nodes`) leaves forgotten nodes out and omits
the internal `forgottenAt` audit timestamp from each response node; the row and
its public keys stay, because task attempts and retention receipts reference
it, the relay keyring's anchor is proved against it, and a kept revoked key can
never pair again. A forgotten node's name is free for a rename.

**Node identity is independent of sessions.** Signing out; a session expiring
or being revoked, leaves every node paired, verified, and eligible, so signing
back in finds the machines where they were; only an explicit revocation changes
that. Claiming a guest session into an existing account hands the workspace to
the account's user, and the nodes travel with the workspace: same ids, same
keys, same eligibility. The principal that paired a node stays on the row
(`owner_user_id`) as provenance and is not the authorization path, access to a
node is decided by workspace membership plus `runtime.invoke`.

## The read model

Every node also has an immutable public Control Plane reference,
`controlPlaneRuntimeNodeRefId` (`rnr_` plus 26 Crockford characters). Adea mints
it once at registration independently of the UUID; resume, key rotation and
revocation retain it. Discovery consumers join on this reference within the
authorized workspace, never on a display name, transport, key, or array position.
Possessing the reference grants no authority and does not register the node with
the Control Plane; the host integration must present the same reference through
its authorized Control Plane boundary.

Migration `0034_control-plane-runtime-node-refs` expands the identifier generator
and adds a unique, grammar-checked column with a volatile default. Existing nodes
receive distinct references, and older application insert paths continue working.
Apply the schema expansion before deploying a consumer that selects the column.
The field is public identity metadata; it is returned in the existing node read
model alongside the Adea UUID. Control Plane host health, RuntimeConnection
health, and Adea's proof-derived node health remain separate observations.

`readRuntimeNode` and `listRuntimeNodesForUser` return public material only:
display name, kind, platform, software version, pairing state, timestamps, and
the key list, each key carrying its role, algorithm, public key, fingerprint,
version, and verified/retired timestamps. No private key, credential digest, or
node endpoint is ever part of the view; there is nothing for a client to leak.

**One machine, several nodes.** The desktop app, `adea serve` and an older
pairing of the same computer are separate nodes (separate keys). At pairing a
node may send `hostId`: a SHA-256 hex digest the node computes from its OS
machine id (`/etc/machine-id`, the macOS IOPlatformUUID, the Windows
MachineGuid) salted with the Adea workspace id, so the raw id never leaves the
machine and two workspaces cannot correlate it. It is stored in `host_id`
(migration `0094_runtime_node_host_identity`, nullable, grammar-checked) and is
never part of the read model. `listRuntimeNodesForUser` adds `machine: { key,
matchedBy }` to every node: nodes with the same host id share a key (`host`); a
node without one (it paired before host ids) joins the one host-id machine with
the same owner, OS family and name, or else the other such nodes, as a labelled
guess (`name`); two different host ids never merge, and an ambiguous guess stays
apart (`single`). Settings › Machines lists one row per key.

`health` is derived on read from the last accepted proof, never stored:
`unknown` when no proof has ever been recorded, `healthy` within
`RUNTIME_NODE_STALE_AFTER_MS` (5 minutes), `stale` beyond it. Pairing and
rotation count as proofs, the node demonstrated possession of its key, so a
freshly paired node reads healthy rather than unknown. Nothing sweeps nodes in
the background, so an expired proof cannot silently change authorization.

The list read is deliberately unbounded: a workspace's nodes are the machines
its members pair, which is a handful. It resolves each node with two queries per
node, which is the right shape at that scale, if a consumer ever appears with
thousands of nodes, paginate or batch it then rather than carrying a silent cap.

## Control Plane connection discovery (M11 #37)

`GET .../runtime-nodes/:runtimeNodeId/connections` uses the same workspace
`runtime.invoke` permission and desktop-origin guard as the node identity API.
It resolves the registered UUID in that workspace first, then calls the pinned
public SDK's `runtime-connection.list` with exactly its `rnr_` reference and a
fresh workspace-scoped service credential containing only `runtime:read`.
The bounded, nonredirecting SDK hop and request/trace validation are shared with
the administration proxy. The only accepted query parameter is a bounded cursor;
the page limit is 100. Responses are `private, no-store`.

The projection preserves Adea registration/pairing/proof-derived health separately
from the reported Control Plane node status/health and individual connection
status/health/availability. For a discovered `local_device`, Control Plane node
status is the explicit device-online observation. The registration-only inventory
does not claim device liveness; it keeps `deviceOnline` unknown until discovery.
The
response also distinguishes discovery success from Control Plane service
readiness, which remains `unknown` because the discovery response does not report
a readiness signal. It carries adapter/driver/harness versions, capability
support, compatibility limitations, grant requirements, entitlement state and
eligibility reason/remediation codes. It is metadata only: public keys, node
endpoints, native paths, process handles, credentials, free-form upstream labels
and native session state are excluded. The nested node's reported location must
match the registered kind. Missing/foreign node references, changed location,
duplicate connection identities and managed-cloud entries fail closed.

Every read reclassifies stale, expired or future inventory observations using the
five-minute admission window. The discovery contract of the pinned `@adea-ai/sdk`
(`apps/web/package.json`) does not report host reachability,
Control Plane readiness, RuntimeTransport or session operations. Those fields
remain typed `unknown` with the specific
`control_plane.runtime_connection_discovery.*` dependency that must publish each
signal. The `discovery` field reports only whether this inventory read succeeded;
it is not an overall readiness or host-reachability result. The DTO must not infer
`direct_local` or `remote_gateway` from location or change connection identity.
Actual execution resolution owns the selected transport. Discovery remains a
read model, never an execution or authorization proof; execution must freshly
admit the registered node and respect the Control Plane's policy/capability gates.

An unconfigured signer, inaccessible service, rejected or invalid discovery reply
returns registered node metadata with `discovery.state: 'unavailable'` and no
connections. This differs from `available` with an empty inventory. It never
changes execution location, node registration, canonical conversation metadata,
ContentSyncDevice authorization or history availability. Missing/foreign Adea
nodes retain the generic workspace refusal. Consumers use the typed
`listRuntimeNodeConnections` API client; native Dev Runtime discovery retains its
existing host authority and cannot be replaced by this cloud projection.
An aborted request remains cancelled through the route and SDK fetch timeout
boundary; cancellation is never converted to an empty successful inventory or
an unavailable read model.

An offline execution host may queue new work while authorized synchronized
conversation history remains available. Local-only body content keeps its own
unavailable state; neither content state is derived from the execution-host
observation.

In Settings › Machines › Your machines, the Runtimes button on a paired machine
opens this read model as a read-only inspector. Hosts are listed through the
existing authorized identity route; the typed client keeps only display, version, registration and proof
fields in its inventory projection, excluding keys and arbitrary trust metadata.
Viewing a host is inspection, not execution selection. Its connection pages keep
node health, connection health, compatibility, grants, entitlement, capabilities,
limitations and reported eligibility distinct. Discovery never supplies an
inferred transport or changes conversation/history availability.

The lazy pane queries only while it is open. Query identities bind
client, workspace, node and cursor; scope changes reset the inspector and abort
unused reads. Pages are not retained after their last observer leaves. Pending
refreshes and failed reads hide previous inventory, and successful empty results
remain distinct from unavailable discovery. The displayed proof/inventory ages
to stale, expired or unknown without background network polling. Explicit
refresh and committed node events fetch current observations. Either node read
can downgrade revoked/stale/unknown registration; discovery is never admission.

### Local native-session diagnostic

In the desktop app, Native session inventory in Settings › Machines › Your machines is an explicit,
on-demand diagnostic for this desktop. It is available independently of cloud
registration and the paired machine list, including when no host is registered
or cloud discovery is unavailable. A cloud registration ID is not a local node
identity mapping and is never supplied to this action. The UI names only its
displayed workspace; the desktop service selects its own signed local node.
An optional explicit node assertion on the service must match that same local
node. Workspace or provider replacement clears previous results even if the
new provider reuses an opaque binding generation. It reads only through the
desktop runtime service's signed
account/workspace/node scope and rechecks that binding before and after each
page. The provider also binds to the live desktop session and account-principal
accessors as an invalidation fence: a login, sign-out, principal change, or
session rotation in the same workspace aborts a read and clears the previous
result, even while the runtime service still holds a cached scope. Composition
withholds the diagnostic during authentication/bootstrap and replaces it only
after the current workspace scope selection settles. The replacement reads a
fresh signed shell scope; a refused selection keeps it unavailable. The old
provider remains invalidated through a monotonic local admission generation,
even if the same app identity returns; other workspace services need not remount.
These app identity values are not treated as runtime scope and are never included in the
inventory. The action never creates or resumes a session. It downloads one local
JSON section with at most 1,000 records, at most 500 records per
`dev.session.list` page, and at most 1 MiB serialized output; a section that
cannot meet the byte bound is unknown rather than a partial success.

The file contains only the existing native-session snapshot allowlist:
account, workspace and runtime-node ownership; stable session, project and
worktree references; lifecycle, archived, generation and version metadata;
and nullable harness-installation/run and agent-profile references/version.
It excludes transcripts, prompts, process/terminal state, credentials, and
provider payloads. The adapter rejects obvious absolute, home-relative, and
file-URL path forms in every retained identifier. These values remain opaque
runtime references, so the string-only runtime contract cannot prove that an
arbitrary reference with ordinary identifier syntax contains no embedded path
text; this diagnostic does not claim that broader guarantee. The file is
downloaded locally and is not uploaded or persisted by Adea. A
missing/offline/unsupported source, malformed or foreign row, changed signed
scope or desktop identity, timeout, cancellation, or output-bound
failure leaves the inventory unknown; it is never represented as an empty
success. Cancellation prevents later pages and discards late replies, although
the desktop transport cannot withdraw a command already in flight. A later
capture uses the same stable session identity so the migration comparator can
compare records across restarts.

## Durable events

Every state change is recorded through the one publication path
(`appendWorkspaceEvent`), so the workspace's event stream and the audit trail
see it in the same transaction as the change:

| Event                         | Payload beyond `runtimeNodeId`                                |
| ----------------------------- | ------------------------------------------------------------- |
| `runtime_node.paired`         | `actorUserId`, `challengeId`, `kind`, `signingKeyFingerprint` |
| `runtime_node.key_rotated`    | `actorUserId`, `keyFingerprints`                              |
| `runtime_node.proof_accepted` | `actorUserId`, `challengeId`                                  |
| `runtime_node.revoked`        | `actorUserId`, `reason`                                       |
| `runtime_node.forgotten`      | `actorUserId`, `revoked` (whether forgetting revoked it)      |

Payloads carry fingerprints and ids, never key material, and stay inside the
fail-closed redaction rules of `docs/specs/workspace-events.md`.
`aggregate_type` is `runtime_node` for all five, which is what lets a client
refresh exactly one node's view from the stream. The realtime client's family
map refreshes the runtime-node query group
(`['workspaces', workspaceId, 'runtime-nodes']`), including observed connection
pages. This group remains inside the workspace prefix for membership changes
and complete resynchronization.

## Failure semantics

`RuntimeNodeError.code` is the stable part of a failure; the message is not.
Routes map them as: `not_found` → 404, `unauthorized` → 403, everything else →
409, and a refusal that must not disclose whether a node exists uses the generic
`workspace_unavailable` response. A proof that does not verify is a `400`
`invalid_request`, never a 200 with a quiet no-op.

Requests that claim to come from the desktop shell (`x-adea-client: desktop`)
are additionally held to the shell's own origins, and answers to them are
`private, no-store` and carry CORS only for a trusted origin; the same guard
the rest of the workspace API uses (`docs/specs/desktop-auth.md`).

## Retention

`pruneRuntimeNodeCredentials` removes expired challenges in bounded batches. Nodes, keys, and events are never pruned: an identity that was
revoked years ago is still the answer to "which machine was that?".

Like `pruneWorkspaceEventsBefore`, this is a retention function an operator or
scheduled job calls; nothing runs it automatically, so the local database and CI
never depend on a timer and a missing scheduler cannot silently shorten a
challenge's life.

## Node-signed retention receipts

`POST .../runtime-nodes/:runtimeNodeId/retention/cleanup-receipts` accepts a
cleanup receipt signed by the paired node's active verified Ed25519 key (#1221).
It never resolves or mints a user session. The streamed body is bounded to
4 KiB and holds `{ category, envelope, receipt }`, where the envelope is
`{ version: 1, keyId, nonce, issuedAt, signature }` with canonical UUIDs, UTC
millisecond timestamps and a 64-byte base64url signature. The signed bytes are
the UTF-8 JSON serialization of `['adea-runtime-node-delivery', 1,
'retention.cleanup_receipt', workspaceId, runtimeNodeId, keyId, nonce, issuedAt,
bodyDigest]`, where `bodyDigest` is the SHA-256 of the category and receipt
fields. `@adea-ai/types/runtime-node-retention-receipt` supplies the parser,
message builder and WebCrypto verifier. Validity is two minutes with at most
30 seconds of future skew.

Foreign or retired keys, revoked nodes and unavailable workspaces share one
`runtime_node_unavailable` refusal. Admission
(`packages/db/src/runtime-node-retention-receipt.ts`) re-verifies the key under
the retention subject, workspace, node and key locks, so a key rotated while the
receipt waits is refused. The envelope nonce is the receipt's idempotency key.
Recording a receipt deletes nothing; it is only an append-only record under a
live deletion request.

## What pins this

- `packages/db/tests/integration/runtime-nodes.test.ts`: pairing and resume,
  the second device, challenge
  replay/expiry/purpose/node binding, the role↔algorithm rule at both layers,
  rotation ordering, revocation semantics, sign-out and account-switch
  boundaries, cross-workspace invisibility, the read model, the durable log,
  retention, cross-node proof binding, stable Control Plane node references,
  default/backfill uniqueness, and reference grammar/uniqueness constraints.
- `apps/web/test/runtime-node-proof.test.ts`: real Ed25519 signatures: exact
  message shape, tampering, replay across workspace/node/purpose/kind, an
  impostor key, and malformed input treated as failure rather than an exception.
- `apps/web/test/control-plane-discovery.test.ts`: actual public SDK fixtures,
  exact node/location binding, duplicate/cloud refusal, independent health,
  freshness, grants, compatibility and metadata-leak canaries.
- `apps/web/test/integration/runtime-node-connections.test.ts`: the real route,
  temporary-session authorization, SDK fetch boundary, typed API client and data
  query; covers pagination, cancellation, sanitized failures, offline node reads
  alongside authorized ContentRef history and audience denial.
- `packages/api-client/tests/unit/control-plane.test.ts`: encoded node discovery
  requests alongside the catalog and credential API contracts.
- `packages/types/tests/runtime-node-retention-receipt.test.ts` and
  `packages/db/tests/integration/runtime-node-retention-receipt.test.ts`; the
  signed receipt wire format, exact parsing, purpose/scope/digest binding, the
  verifying fingerprint, and refusal after key rotation or expiry while waiting.
- `apps/web/start/browser/runtime-nodes.e2e.ts`: the whole flow against an
  isolated host and PostgreSQL, including the desktop-origin guard.
- `scripts/checks/event-stream-authorization-boundary.test.ts`: the stream authorizes
  with `workspace.events.read` at both the first byte and the mid-stream
  recheck, and every role that can read a workspace holds it.

# Model metadata and explicit payer disclosure

Model connections live on the workspace's main machine, beside the provider keys.
A browser or phone reaches them only over the end-to-end device relay, once the
main machine approved that session: Adea's server carries sealed envelopes and
never reads, proxies or stores model metadata. The machine's Pi host never accepts
a reusable provider secret, runtime authority, caller-selected target, payer
assertion or spending grant. Connection metadata is separate from connector
credential administration.

`@adea-ai/api-client/model-connections` defines the product DTOs and a structural
`AgentHqModelConnectionsClient` interface. `AgentHqApiClient` implements it over
the relay (`createRelayModelConnections`): registration/revocation, list, role
defaults/get/set, selection preparation and funding reads. A session whose relay
is not approved has no model connections to reach and gets
`MachineNotConnectedError`.
`@adea-ai/data/model-connections` provides workspace-scoped reactive query and
mutation hooks. Updating defaults uses the accepted revision and idempotency key;
lead, child and direct choices remain independent. A missing choice does not
inherit another role's model or take over a direct/native session.

Registration takes only `credentialRef`, `credentialRevision` and an idempotency
key. The reference is the existing cloud-credential metadata's canonical
`credentialId` (`crd_` followed by 26 Crockford characters); no new secret is
accepted or written. A string with a different identity format cannot be
registered. Revocation takes only `connectionRef`, positive `expectedRevision`
and an idempotency key. Both use the existing `credential:write` scope. The
upstream service derives provider/account/auth/provenance from trusted vault
metadata. The product mutation response strips credential/grant/owner internals
and returns no assessed models. Create/revoke mutations invalidate the current
workspace's inventory and defaults; only a subsequent qualified inventory read
can supply model readiness.

## Refused lead checks keep their reason

A Control Plane refusal of a lead turn (preparation, or the funding recheck at
explicit start) can carry one value of the model readiness `reasonCode` set, such as
`QUOTA_EXHAUSTED` or `CREDENTIAL_EXPIRED`. Only that exact vocabulary crosses
the server boundary, and only from a refusal on a client-error status whose
request ID matches; provider text, other codes and server errors stay the
generic runtime failure. The lead turn then reports `MODEL_NOT_READY` with the
bounded `readinessReason`, nothing is stored or dispatched, and the UI shows the
matching remedy while saying nothing ran and no other model was substituted. A
blocked payer read names its remedy the same way. An unnamed or unknown reason
reads as "could not be verified". These are projections only: they authorize no
inference, and a later check is always a fresh Control Plane decision.

The Control Plane refusal (CP #1159) is HTTP 409 `PI_LEAD_MODEL_NOT_READY` (class
`conflict`, not retryable) with `error.details.reasonCode` from the same
vocabulary. READINESS_UNAVAILABLE is the same code as a retryable 503 (class
`runtime_unavailable`). The SDK parses the reason into the closed
`ControlPlaneClientError.reasonCode` and drops `details`; Adea consumes that field
only, behind its own allowlist and a matching request ID. The installed 1.18.1 has
no such field, so a 409 there is a known refusal with an unverifiable reason
(READINESS_UNAVAILABLE) until a release carries it. A 503 counts only as the exact
envelope (code, retryable, class, and no other reason); any other 503 stays the
generic failure. A byo_api selection paid by an Adea account is never ready, here
or in the client projection.

## New direct sessions

The stored `direct` default initializes a NEW launched desktop conversation only.
Existing sessions keep their provider and model, and a model named when the
session is created always wins. The conversation host reads the default before any
session exists. A failed or unreadable read, a revoked or missing connection, or a
model that is not ready blocks the start with its remedy; nothing substitutes
another model. Only a successful read that names no direct model leaves the harness's
own model. An `unavailable` defaults response (SDK unsupported, no configured
execution target, or metadata that cannot qualify its target) never read the stored
default, so it blocks with a recovery message; a deployment without model metadata
therefore cannot start launched conversations until it is configured or the user
sets a model for that session. The default's
`providerModel` is sent as the launch `modelId`, and the desktop host refuses one
it cannot run. The choice made before the host create is dispatched, including
"no model", is kept for that idempotency key: a retry after a lost response
replays it even if the stored default changed meanwhile, while a start that was
blocked before any create is decided again on retry. Sessions created empty on a worktree choose no model at creation, so
this default does not apply to them. Readiness is a projection from the listing;
direct sessions are never gated by the Control Plane.

## Funding boundary

Funding reads take only the accepted execution ID, attempt ID and selection
reference/revision. The host must authorize that exact binding against accepted
server records and the current product audience at both request and publication
boundaries. The production route composes the canonical database verifier for
the retained prepared binding, original actor and current workspace/topic/profile
audience. Missing records or database failures deny the read; workspace membership
alone never grants payer disclosure. Public SDK and host-target activation remain
independent prerequisites.

The canonical upstream `model-funding-display/v1` response binds its Control
Plane workspace and all four references. A ready response requires explicit
authenticated `fundingOwner` evidence, provider/model/account/auth/funding source,
authority revision and expiry. Connection ownership or account reference never
substitutes for payer evidence. The product projection verifies the mapped Control
Plane workspace and emits the authorized Adea workspace UUID. Credential, grant,
authorization and payer-evidence references do not enter the product response.

Expired disclosure or revoked authority exposes only the exact binding and a
bounded blocked reason, including when expiry occurs during the final publication
check. The query key includes workspace/execution/attempt/selection/revision;
funding has no retained cache window or automatic retry. Consumers must also
check freshness and the exact current accepted binding before displaying payer
data. A ready disclosure never confers execution or physical-send authority.

## Requested payer

A lead turn can ask for a payer before it runs. The composer's Who pays pill (in a lead
conversation and in New conversation) lists the funding sources (`byo_api`,
`external_subscription`, `hq_managed`) that the machine's model inventory reports with at least
one ready model. Picking one sends `requestedPayer: { fundingSource }` with the lead admission. Adea
keeps it on the immutable intent (`requested_funding_source`), so a retry with another payer is an
idempotency conflict. The value is a constraint and never grants funding authority. The browser
never infers a payer from an account.

Prepare honours the request or refuses it. The preparation's own `model-funding-display/v1`
disclosure must name that funding source. Any other source, or one the disclosure leaves out, is
refused with `REQUESTED_PAYER_MISMATCH` before anything is stored. The funding recheck at
explicit start applies the same rule, and so does the desktop's local record of a turn. The
person still reviews and confirms the exact payer disclosure (`fundingOwner`, account, revision)
before start, as described above. The machine's Pi host takes no payer input, so a requested
payer that the selected model's connection cannot satisfy is refused and never substituted. The
composer warns before sending when the picked lead model's connection declares another funding
source.

A group conversation's composer has the same Who pays pill, without the model pills (a group's lead
runs its own models). The pick travels on each address request (`POST …/turns` with
`requestedPayer`), and the lead turn that request admits stores it on its intent exactly as a direct
lead turn does: a repeat of the same (message, Agent, revision) with another payer, or none, is a
`409` conflict, and prepare and start refuse a mismatched disclosure. A group lead-mode message
(`leadTurn: true`) takes `requestedPayer` too.

## Conversation project and the Pi host

A conversation can be filed in an Adea project: a new topic, and a group made from one, keep it.
Adea records the project with the lead turn (`conversationProjectId` in the current lead product)
and hands it to the session beside the intent (`conversationProjectId` in the `relay-intent`
response). The `pi-lead-intent/v1` intent always keeps `projectId: null`. The Pi host reads that
field as a Control Plane execution scope: a value would switch the turn to a project plan that the
device's relay principal has no grant for.

Hosts that advertise `features.leadIntentConversationProject: true` on `GET /v1/device` accept an
optional `conversationProjectId` on the intent (1 to 128 characters from `[A-Za-z0-9._:-]`). They
record it with the turn and report it back, and never read it as a scope. Earlier hosts answer
`GET /v1/device` without `features` and refuse the field with `RELAY_INTENT_INVALID`. Adea cannot
read which host a machine runs, because the relay is sealed end to end. The session that delivers
the intent decides instead, in the api-client lead client (`createRelayLeadClient` in
`packages/api-client/src/relay-lead.ts`):

- The intent goes to the machine as the session's own sealed command. Adea neither signs nor
  digests it, so the session can add the field. The host's product evidence digest covers whatever
  intent it receives.
- When the handover names a project of that shape, the client reads the machine's
  `GET /v1/device` over the relay and adds `conversationProjectId` only when `features` has
  `leadIntentConversationProject: true`. An absent or malformed `features`, a flag that is not
  exactly `true`, or a read that fails all count as unsupported, and the field is left out. Without
  a project, nothing is read and the field is left out.
- The read is kept for the lead client's life (one per connected machine and session) and is read
  again when the keyring revision the session seals under changes. A failed read is not kept.
- The client remembers the shape each intent was first sent with and repeats it on every retry,
  live or queued, because the host refuses a changed intent with `RELAY_INTENT_CONFLICT`. An intent
  queued for an offline machine is sent without the project unless an earlier read of that machine
  advertised it. If a re-delivery after a reload meets `RELAY_INTENT_CONFLICT`, the client repeats
  it once in the other shape, adding the project only for a machine that advertises it.

Adea's lead-turn records do not show the project the host reports back.

## Evidence

Focused tests cover strict request boundaries, existing credential scopes, role
isolation/CAS, wrong-workspace and explicit-override rejection, revocation,
explicit payer evidence, exact accepted funding binding, request/publication
authorization and expiry during publication. Adapter-port fixtures use synthetic
signed service credentials and deterministic metadata; they do not certify an
integrated live Control Plane, runtime or provider.

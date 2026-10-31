# Lead-turn admission and product candidate

This continuation supports [U1 (#1172)](https://github.com/adea-ai/adea/issues/1172)
and [U2 (#1173)](https://github.com/adea-ai/adea/issues/1173) after the independent
workspace lead/topic foundation. It does not implement their integrated acceptance journey.

The product candidate adds model defaults and exact payer review, channel-bound intent
recovery, preparation, explicit dispatch, status/progress and truthful cancellation.
These paths remain unavailable without the released compatible SDK and trusted runtime,
model, original-actor and publication composition. Focused mock/port tests are separate
from PostgreSQL, actual packaged HTTP/runtime and mounted UI qualification.

## Atomic canonical admission

The existing message endpoint accepts an explicit `leadTurn: true` with a body or body
reference, artifacts and mentions. A caller cannot supply execution, session, selection,
plan, budget, sender or child authority in this mode. Ordinary message writes and direct
project/session history remain unchanged and create no lead intent.

`createLeadTurn` locks the live workspace, membership, direct channel, designated lead
and current audience through the transaction. It requires the sender and lead to be
channel participants and the user audience to retain workspace membership. Message,
canonical `message.created` event and `lead_turn_intents` row commit together. Failure
before commit rolls all three back. A retry after commit returns the same message and
intent; changing request content or admission mode under the same key conflicts.

The intent uses a UUID and `lead-turn:<UUID>` dispatch key. It pins Adea and CP Agent
identities, profile identity/version/revision, channel version/visibility, original sender
and sorted audience references. It contains no credential, model authorization, copied
message body or runtime session. The canonical message remains the content authority.
Retry and inspection recheck live authority rather than treating these pins as a grant.

Migration 0043 adds only the intent table and preserves all previous table definitions.
It intentionally admits only `state: 'blocked'` with
`reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE'`. The API returns that bounded receipt.
Saving a message is therefore distinguishable from runtime admission and execution.
The receipt is durable recovery identity for a future authorized dispatcher, not evidence
that a dispatcher is currently installed. An authorized participant can inspect the
receipt via the server database function without taking over the original sender's intent.

## Model readiness boundary

`model-selection-readiness.ts` accepts only the agreed `{ ready, reasonCode }` projection
and maps safe reason codes to bounded remedies. Unknown, malformed, contradictory or
extra-field objects become `READINESS_UNAVAILABLE`; upstream free text, credential refs
and secrets cannot reach the result. This projection is not model resolution or an
inference grant. Connector credentials never imply model readiness.

## Original integration prerequisites (historical)

The SDK pinned when the initial slice was written did not expose the new model-connection and Pi lead dispatch
operations, and its signer scope union did not include execution admission,
read or cancellation. That slice changed no scopes or credentials. CP's
unpublished source contracts are useful for agreement but do not establish a public SDK
release or deployed composition.

Integration needs the released typed SDK, an authorized signer/service composition and
a trusted resolver for this exact UUID intent. CP must resolve accepted plans, attempts,
reservations and current product audience before inference, with project identity optional
for a standalone workspace lead. It must preserve the canonical `ses_` runtime session
mapping and immutable model selection, never invent a project or infer dispatch from history.

The original packed R1 proof accepted an optional/null project at its product authority port,
but that artifact's canonical execution plan required a project. Workspace-only input
therefore fails with `PI_LEAD_PROJECT_SCOPE_REQUIRED` before any admission marker,
command, attempt or budget record. Supporting a standalone workspace lead requires that
canonical plan/admission scope to support it as well as the SDK and signer prerequisites.
The product must not attach an unrelated project to bypass this boundary.

The later workspace-kernel and R1 source work must be qualified through a new immutable
composed artifact before this old negative receipt can be superseded. Source-positive
tests alone do not upgrade the earlier package proof.

## Prepare, disclosure and explicit start

Saving a lead message retains the draft and creates only its canonical message and blocked
intent. Recovery/status/progress reads cannot prepare or start inference. Preparation
persists the server-resolved execution/attempt/selection binding and the upstream retained
preparation reference/expiry without a runtime handle or session claim. The UI shows the
trusted provider, model, account, authentication mode, funding source and explicit payer;
it never infers the payer from the connection administrator. Before explicit start it
rereads the exact funding binding. A changed payer, revision, model or expiry blocks the
same accepted attempt. A fresh admission after canonical cancellation or expiry is required;
that retry path is not yet connected. The server independently checks retained confirmation and current
authority before runtime start. Missing confirmation composition denies dispatch.

The immutable R2 host-binding candidate is
[CP #962, `6475b1a49e1a49e9e79624829ac93c426535bafb`](https://github.com/adea-ai/control-plane/pull/962).
Its public funding schema remains unchanged. The host derives original actor and accepted
execution binding from server records; transport, admission and vault lease identities
remain separate. It retains the full current funding view as one immutable winner per
attempt, with expiry bounded by five minutes, funding and admission. Its private
confirmation reference is not a client capability. Native provider and recorded-spending
consumers must share the confirmed `forExecution` facade at physical-send boundaries.
This source identity does not establish a registry release, deployed composition or the
combined Adea/R1/R2 candidate proof. Production remains unavailable until that composition
and its exact artifact are qualified.

Interrupted unchanged message saves retain their local retry key; changing topic or
content creates a new submission. Canonical intent replay remains the server authority.
Prepared recovery remains read-only until an explicit confirmed start. Running, pending,
uncertain and terminal turns cannot be prepared again. Audience changes invalidate late
responses and payer confirmation without touching drafts or independent direct sessions.
Cancellation displays the observed acknowledgement, including `cancelling` when provider
charges or the final outcome remain uncertain. Waiting-for-input approval actions remain
unavailable until their governed interaction API is composed.

An external dispatch whose acknowledgement is lost may leave `dispatch_pending` without
its dispatch reference. The candidate uses R1's optional `pi-durable.lead.lookup` read
operation with only the canonical intent ID. Current reader, original actor and audience
authority are required. A null or incomplete receipt keeps the turn pending; only actual
persisted execution/attempt/dispatch/session references matching the accepted binding can
be retained. A subsequent status read supplies the observed execution state. Lookup cannot
prepare, replay funding, infer a new session ID or restart model work, including after
preparation expiry. Missing lookup composition keeps recovery unavailable. Its source
contract and fixture tests are not an immutable packaged or live integration claim.

Child outcome delivery needs the exact admitted parent/child mapping and retained J1
inbox artifact. The opt-in child reconciler calls the versioned Control Plane child
publication operation for each retained terminal child, verifies the exact parent
and child attempts, then rechecks that operation while holding the current Adea
reader, original actor, runtime-binding and rollback locks. Under the same canonical
channel lock it also decides every addressed claim that carries the lead intent, before
any message or receipt replay: a legacy claim without a retained grant binding, or claims
that disagree on the grant id or revision, hold the outcome exactly as they hold a lead
result. PostgreSQL migration
0063 commits one canonical channel message and an independent
`lead_child_publications` receipt in the same transaction. Duplicate delivery and
process reconnect replay the receipt; contradictory evidence is refused. The
desktop child poll retries the explicit publication command on reconnect. Its
ordinary child GET remains read only.

The published message includes a bounded plain-text conclusion only when the canonical
Pi result producer attests one for the exact terminal child attempt. Otherwise it is a
bounded terminal-state summary. Control-bearing, oversized or noncanonical result JSON
is withheld. A Control Plane `resultRef` remains an opaque artifact reference, not
readable result text or an artifact read grant. A separately authorized artifact-content
reader and combined installed-SDK/desktop acceptance are still needed for substantial
child artifacts. The installed SDK must export
`getPiDurableChildPublication`; older releases leave this path unavailable.

A retained child's role and failure code are owned by the Control Plane, whose published
schema types both as free strings. One canonical token grammar in `@adea-ai/types` therefore
governs every Adea path: a role and a failure code are each a token of 1 to 256 characters
that starts with an ASCII letter or digit and then uses only ASCII letters, digits, `.`, `_`,
`:`, `/` and `-`. The SDK adapter refuses a non-canonical or non-terminal publication before
it becomes evidence, the publication transaction refuses the same values, and the mounted
surface shows a non-canonical role as an unknown role and omits a non-canonical failure
code. A value the surface may show is therefore a value the product may publish.

The display read and the server projector order children by the instant they were
accepted and by delegation id within one instant, so the same instant spelled with a
different precision is one ordered page and not a regression. An unavailable child read
keeps the Control Plane's own reason for it: a lead that was never dispatched is not an
unusable response. The receipt digest of a published outcome is computed over canonical
JSON, so two deliveries of the same outcome hash the same however their evidence was
constructed, and a changed outcome still conflicts. Migration 0063 is new in this change,
so no released receipt depends on the previous digest.

## Optional selected-child native metadata read

The existing authenticated children GET route also accepts exactly one
`targetDelegationId` query parameter. `AgentHqApiClient.getLeadTurnChildTarget`
selects this bounded read; it cannot supply a native handle, session, task,
generation, dispatch receipt or authority. Normal child paging is unchanged.
The runtime authorizes the retained parent, reads its exact dispatch through the
optional SDK adapter, then rereads canonical authority and parent identity before
returning an allowlisted sample. It writes no receipt, session, intent, funding,
publication or cancellation state and does not call status or dispatch.

The installed SDK must export both `getPiDurableLeadChildTarget` and its actual
request/response schemas. Older releases keep only this optional read unavailable;
ordinary lead preparation, dispatch, children and direct sessions remain supported.
There is no guessed HTTP fallback, copied SDK schema or new signer grant. The
existing scoped `execution:read` credential is used by the normal composition.

An available `childTarget` includes the selected delegation/execution/attempt and
`control_plane_reported` native session/task/connection/state/time. Native inference
generation keys are deliberately withheld: they cannot become an Adea
RuntimeSession generation. A canonical child state and sampled native state can
differ; neither confirms native termination or provides a job-cancel capability.
Unavailable responses contain only a bounded reason. This API read does not attach
a session, enable `onJobCancel`, introduce a polling fanout or change the shared
chat canvas. RuntimeSession adoption and target-aware cancellation remain open.

Candidate consumer qualification used CP source head
`fd0a8dc930e782af60ea96681c56e7125c49c79e` (PR1338), clean source digest
`sha256:08e0707095196417f6400b72d994eb7f7fd5993b9b2589bf13562d1bd83ba170`.
The existing `scripts/pack-pi-durable-candidate.mjs` packed the actual public
artifacts; hashes were checked before isolated installation:

| Artifact    | Candidate manifest version | Archive SHA-256                                                    |
| ----------- | -------------------------- | ------------------------------------------------------------------ |
| contracts   | 1.23.1                     | `2e2a3ce2644354ed6bdcb7a13b878c369d2dcafe0780636703112550e8ef17a6` |
| runtime-sdk | 1.17.2                     | `bf76afec64af181e94d31dda6665584eec335b4812241bfc231f176a4d067450` |
| sdk         | 1.22.1                     | `9660110f9268c8b2d1508a687b37bd647c84f85b5abc86e4c88b2226233cdc27` |

These are local candidate contents, not registry releases with those versions.
A disposable consumer installed only these archives and exact Zod 4.6.6;
Bun's SDK path override exercised the real candidate method/schema in the Adea
adapter/composition tests: 25 pass, 191 assertions. The same tests against the
unchanged registry installation leave the missing optional operation unavailable.
The candidate's strict schema rejects `runtime_authenticated` target claims.
The CP transport in these consumer tests is scripted; no model, live provider,
real PostgreSQL-to-native journey, native control or hosted deployment is qualified.
The separate CP production-composition test starts the real local Pi child under
synthetic provider/read-authority fixtures. These receipts remain distinct.

### Published SDK follow-through

After CP #1338 merged, the normal release publisher shipped SDK 1.23.0 and
runtime-sdk 1.18.0. Exact official registry lookups independently resolved both
packages. Qualification against those releases passed the consumer read tests,
but exposed a real source/installed-package compatibility regression. #1630
therefore retained SDK 1.22.1/runtime-sdk 1.17.2 and the earlier joined source
pin; the selected-child capability remained optional/unavailable in that slice.
No local archive path or candidate override enters the application lockfile.
The independently verified forward-release integrity values are:

- sdk1.23.0: `sha512-fdn6v8pmZjF0yQScyb9aRTiPe5vcPqqclnaYMYip6SIv0NI1683oEzLjTEwCfFGAsiPIEjhHvS+7uxOPHntyGg==`
- runtime-sdk 1.18.0: `sha512-mzMMy3WT08GMUI3rsPzfj5+Mj+EQzRgICduX7AWd/nhrM4+xqumdylw/R8hXpXJVk9xdNZYFIxFqR7bg9hLe8Q==`

The same real SDK method/schema adapter/composition tests pass against the
published packages: 25 tests, 191 assertions, including rejection of an invented
`runtime_authenticated` source. The earlier registry SDK 1.22.1 run exercised the
optional-unavailable path. Missing capability/parser port tests retain that
compatibility boundary. Neither publication nor these scripted consumer tests
prove a deployed CP route, provider account, native adoption or cancellation.

The disposable PostgreSQL integration also exercises the actual product GET
handler and canonical receipt authority: a selected direct-topic child sample
adds no runtime receipt writes, duplicate selectors and outsiders are refused,
and canonical message removal during the awaited CP read returns no native
metadata. It verifies the adapter was read before that revocation. Group cancel
authority remains separate: group child reads stay denied under the existing
direct-only read policy. The CP adapter in those route cases is explicitly
scripted; it is not the native provider proof.

The strict installed-package verifier was attempted against clean release source
`63c095c6fafc1a3b5484aaa0e9f5c5ac22227085` and its packed manifest (source digest
`sha256:09bb3a955445ab35f63da1ab8ee81be9afefb829370950b7baf92586c08b1448`).
The initial origin assertion assumed all packages realpath inside the project.
The observed install uses Bun's documented [global virtual store](https://bun.com/docs/pm/global-store):
the consumer's versioned `.bun` entry links into the package cache. Independent
registry inspection verified all three locked SHA-512 archives and all 98 installed
files, including manifests (contracts 43, SDK 14, runtime SDK 41).

The test-only origin repair checks the exact manifest/lock resolution, the
consumer's versioned store link and its canonical target. Global-store origins
additionally require the actual registry archive matching the lock's SHA-512,
correct package identity and the complete regular-file set/bytes. Workspace,
file/link/git substitutions, arbitrary cache lookalikes, altered/extra/linked
payloads and missing integrity are refused. Both SDK and runtime SDK must also
resolve the exact verified contracts instance. Fourteen focused source tests cover
these controls. `PI_FACTORY_REGISTRY_ARCHIVES` supplies a directory of exact registry
tarballs; no network request or install occurs inside the verifier. Every prior
clean-source, candidate-archive and source-payload assertion remains in force.

The one full retry passed origin verification and then correctly refused at the
existing CP-source payload assertion: registry contracts 1.23.1 retains comments
in `dist/canonical-json.d.ts`, while the release-source build strips them. The
registry file SHA-256 is
`18b704b96f2e2025686194ecfea57ffda6f54f65c1c0b325a5596e01469bacc5`;
the built file is
`81175b6c7a89c8d90df61bd3fe231f1d41aa39b157af9129fc76dbac39de9d67`.
No comments were normalized or ignored and no expectation was advanced to make
that gate pass. No joined database work followed the refusal. The historical
`source-journey.json` remains the original release/SDK receipt, and the new
published-SDK read tests do not supersede its full joined-journey qualification.

After restoring the prior exact pins, a clean build at historical CP `48e82a02`
passed all 11 package-only identity controls under Bun 1.4.4/Node 24.21.0. The
actual installed global-store consumer and untouched copied project-store install
both pass the full source/package verifier; separate SDK
and runtime sibling substitutions fail their exact instance guards. Registry
byte/file-set/pin failures and separately rehashed source-archive payload/load-field
failures each reach their intended assertion. These tests do not open a database.
The full joined command was not run against the unowned fixed-port database.

A disposable contracts-only `--removeComments false` build experiment reproduces
the published `dist` bytes across all three forward packages and passes the
unchanged distribution ceiling (11.2 MiB of 12 MiB). It is experimental output,
not a clean source/config qualification. The subsequent CP #1340 source repair
and forward proof below resolve that producer scope and byte mismatch.

### Forward registry and owned joined qualification

After CP #1340 merged at `06b07a35d4575740dddb60e072609457ce434bb5`, the
forward lane independently resolved contracts 1.23.1, SDK 1.23.0 and runtime SDK
1.18.0 from the official registry and verified their exact SHA-512 against the
consumer lock. It uses the existing actually published tuple; release #1341
publication is not assumed. `source-forward.json` records the explicit source
and registry tuple. Historical `source-journey.json` remains unchanged.

The strict installed-package/source verifier passes against the clean merged
producer, source digest
`sha256:fa6d7b8c19a367e1ae3e46b8ffa6e675edfd06daadff01a0f5c99ce4fce4c3dd`.
The actual installed and copied-install positives and all exact-stage negatives
pass 11/11 with the forward tuple. No declaration, payload or load-field bytes
are normalized or exempted. The existing read adapter now has its actual
published method/schema; this adds no native control authority.

The selected SDK proof runs through the disposable integration runner: 9 passed,
0 failed, 51 assertions. The broader journey passes 33/33 with 296 assertions,
including lost replies, real Adea driver process crashes/restarts, duplicate
completion/publication replay and periodic recovery. Those remain fixture-bound
proofs; they do not establish native RuntimeSession adoption or cancellation. The real local PostgreSQL migration verification and
auth lifecycle precede those tests. Provider/runtime, account, tool and profile
ports remain explicit fixture bindings. Child funding is the existing finite
profile allowance, with no new allocation policy or spending grant.

The child harness no longer accepts the historical fixed-port listener. Before
provisioning, the runner verifies source, archives, registry tuple and installed
bytes. The harness checks the direct parent runner's active local disposable
lease, exact identity, exclusive claim/token and bound app-role database URL.
Caller/reusable/foreign/settled/missing proof and legacy 55432 are refused. The
runner derives its child resource token from the canonical run ID for both named
and generated runs. Selected child runs atomically refuse previous leases/claims under their claim writer locks.
Read-only snapshots are not admission authority; reconciliation preserves prior
evidence. Project state is checked again after claims/builds before DB work,
and never-started resources are retained on refusal. Any existing project
container/volume/network is refused before reclaim or DB actions; a stale
same-ID changed-port request cannot retarget the database. Existing objects and
ownership records are preserved. The current child allocation and allowance
commands also use this path. The historical legacy SDK command is retired and
refuses before installation or provisioning. The runner uses the exact
repository Compose file and its unique project; cleanup
checks labels and reports confirmed absence. SDK and journey leases both record
child exit zero, all owned containers/volumes/networks removed, and no cleanup
errors. Actual journey mounts were checked: only its owned data volume is
writable and the init bind is read-only. This is local synthetic test
ownership, not a credential grant or production configuration change.

Native single-RuntimeSession adoption, exact generation-fenced child cancellation,
truthful stop-response versus job-cancel UI and real authorized provider/host
execution remain separate unqualified acceptance gates. No C2/schema activation,
manual publication or deployment follows from this source proof.

## Reproducible local checks

The original qualification used Node 24.21.0, Bun 1.4.4 and isolated PostgreSQL with migrations through 0044. Focused commands:

```sh
bun test packages/db/tests/integration/lead-turns.test.ts
bun test apps/web/test/lead-turn-request.test.ts apps/web/test/model-selection-readiness.test.ts packages/api-client/tests/unit/lead-turns.test.ts
```

Database tests cover atomic failure/retry, immutable identity conflicts, wrong-workspace
and nonparticipant denial, revoked audience/profile authority, inspection by an existing
participant and ordinary direct-session bypass. Readiness tests cover every agreed denial
and malformed/secret-bearing objects. Independent review reran 19 database tests and 24
client/server tests across this continuation and the foundations with no actionable
introduced regression. These are real local PostgreSQL and unit results; runtime/provider,
browser UI, production migrations and live lead-to-child execution remain unqualified.

## Actual packed candidate consumer proof

The candidate-only consumers in `scripts/pi-durable-candidate` import the real public
`@adea-ai/sdk` methods from isolated locally packed artifacts. The fixture installs only
manifest-local archives after SHA256 verification; it changes no production dependency
or lockfile. Synthetic service authentication and trusted provider metadata stay in the
fixture. Every successful response is bound to its request/correlation, workspace and
requested resource. Selection overrides also bind the model, connection and runtime target.

The isolated consumer proof passed strict compilation and seven model transport tests
plus two lead response-binding regressions. It then exercised all six model operations
against R2's configured HTTP service: defaults CAS, lead/direct selection, credential
revision/revocation, connection revocation and wrong-workspace denial. These operations
qualify metadata and readiness, not inference or credential use with a live provider.

A real PostgreSQL Adea fixture created the designated lead, topic, canonical message and
UUID intent. Its current-authority resolver supplied database-fetched evidence to R1's
trusted test host. The real dispatch endpoint rejected that workspace-only intent with
`PI_LEAD_PROJECT_SCOPE_REQUIRED`; command, execution, attempt, budget, usage, admission,
runtime session and provider counters all remained unchanged. Retrying the Adea write
retained the same message/intent/event. An ordinary history write created no additional
intent; this does not qualify a live direct session's authority.

An independent, explicitly declared CP project fixture exercised all four lead methods
through authenticated HTTP and actual SQLite/Pi execution with a scripted loopback
provider. Completion, canonical session replay, progress cursor and cancellation passed.
The fixture never wrote that project into the Adea workspace or lead intent. R2's BYO
selection and this separate scripted runtime were not composed into one admission; live
provider execution, production activation and the integrated U2 journey remain unqualified.

For reproduction, supply the two actual artifact manifests and host modules to
`run-candidate-proof.mjs` with its documented CLI flags and an isolated `DATABASE_URL`.
Run Bun from the CP host checkout so Nest uses its declared legacy-decorator compiler
configuration. The proof closes HTTP hosts, consumer packages and database connections
in `finally`; the runner's owner separately stops the task-owned PostgreSQL listener.
Artifact hashes and the host's current source identity are recorded separately in the
result, because a mutable host source is not the immutable package artifact.

## Current independent source qualification

The candidate adds durable admission intents, prepared execution bindings and canonical
publication receipts. Normal repository types passed (31 tasks), the web production build
and rendered shared UI source verification passed, and full repository formatting and lint
passed after ordinary fixes. The focused source suite passed 137 tests and 776 assertions
across 15 files. Restricted-role PostgreSQL passed 11 tests and 58 assertions, including
lookup receipt recovery after preparation expiry without inventing an observed state.
The fixture role has TEMP permission and no database or public-schema CREATE permission.

These checks qualify source behavior and real database persistence. The runtime and SDK
fixtures in the source suite are mocked; mounted UI/browser evidence, fresh combined
R1/R2 packed workspace execution and provider-backed activation remain pending. Earlier
packed workspace rejection evidence is retained and is not upgraded by the newer source
contracts. Installed unsupported SDK versions remain inactive. Partial issues stay open.

## Mounted cancellation visibility repair

The original controls evaluated cancellation visibility from the controller's plain
closure state. A real mounted Solid regression observed the running badge but failed
because the cancellation button remained absent. The controls now read the Solid view
signal through the same cancellability predicate used by the action guard. The identical
single-worker Playwright test passes: initial null state, observed running, exactly one
cancellation request, busy disappearance, cancelling acknowledgement and terminal removal.
Its product transport is scripted; this narrow mounted proof does not qualify the broader
model/payer journey, connected runtime cancellation or any live provider.

## Hosted bundle and composer repair

The hosted Host gate retained a Chat raw-byte failure (325,526 against 310,272).
Lead controls now load only for a designated lead through the existing deferred
Control Plane UI entry, alongside model setup. An initial separate lazy entry passed
the Chat cap but exposed 160 client files against the unchanged 157 cap. Consolidating
the independent lead controls, model pane and shared funding-model chunks into the
existing deferred entry passed every unchanged bundle gate: Chat 308,342 raw bytes and
102,522 gzip bytes, with 157 client JavaScript files. No budget or snapshot was changed.

The hosted conventional failures identified changed failure-notice copy and a thread
composer remount after a same-ID root refetch. The legacy notice is restored, and the
thread mount is keyed by root identity while updated root metadata stays reactive.
Disposal protection still prevents a late acknowledgement clearing a different topic.
The retry assertion now requires the same canonical idempotency key for an unchanged
message, while preserving payload, draft, attachments and successful-clear assertions.

The two original functional browser cases pass, including a strengthened same-DOM
thread assertion. Two additional real mounted composer regressions and the mounted
cancellation regression pass with scripted responses. These five focused browser
cases do not qualify the whole visual suite or connected provider/runtime behavior.
The hosted worker handler errors followed a refused database connection during warm-up
against the intentionally unavailable visual-lane database; the focused local run saw
neither error. The hosted failure logs remain retained separately, and this repair does
not claim that a source change eliminated that warm-up failure.

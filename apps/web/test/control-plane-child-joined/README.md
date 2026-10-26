# Joined backend evidence for Adea #1211

This opt-in source proof sends a real PostgreSQL-backed Adea lead intent through
the authenticated production product reader to the Control Plane production
factory. Lead and child model references come from its model-selection service
and are pinned on the immutable Adea intent. The Control Plane runs in a separate
process using its configured Bun runtime and compiler context.

## Current qualification boundary (2026-10-25)

The current forward consumer pins SDK 1.24.0/runtime-sdk 1.19.0/contracts 1.24.0,
independently resolved from the official registry. `source-forward.json` pins the
normal CP #1354 release at `e21595614eab1ae5057e9117565848b07a0e74dc`, including
reviewed #1353's opt-in contract 3.2 historical reference. The actual Adea install
passes unchanged registry/source/archive/transitive-instance guards (98 registry
files and 92 raw source payload files) without normalization; all 11 package
identity controls pass. Global operation defaults remain 3.0; only the existing
child-target read opts into 3.2 through the actual installed schema/method.

Normal owned-runner qualification at this forward pin passes allocation 15/15,
SDK 9/9, allowance 8/8 and journey 34/34 with unset run ID/generated ports and
verified project/container/volume/network cleanup. That receipt predates the
isolated reader qualification below: the host then had no registered native reader
and correctly returned bounded `UNAVAILABLE` without effects.

### Isolated same-owner historical reader

`host-journey.mjs` now registers a test-only reader over the existing CP adapter.
It checks the retained delegation, runtime-start receipt, parent/child execution
and attempt, successful admitted tool call and original actor before each read.
The accepted parent binding selects the intent. The existing authenticated Adea
product endpoint, using the already configured ephemeral `execution:read` service
assertion, supplies the current actor, allowed reader principal, channel revision
and finite expiry. The authority caps that expiry by the assertion lifetime and
also checks current fixture scope; missing/fenced/expired facts stay unavailable.
No assertion, permission, funding or native identity is created by this reader.

Qualification here is deliberately local to the isolated fixture: only its
registered object, workspace, runtime connection and current adapter are accepted.
A composition reopen replaces the registration. It is not deployed host
attestation or production wiring. The positive test compares the reference with
the actual retained child session, repeats the read and reopens the composition.
Negative controls deny qualification before native reads, substitute genuine
retained parent handles/projections, and revoke existing authority immediately
after a projection. Revocation also fails the outer CP service recheck, so Adea
returns `RUNTIME_UNAVAILABLE` without a historical reference. The tests compare
canonical counts, journal digest, sends, funding, starts, publication, runtime row
and channel messages; diagnostic read counters are not effects.

The normal journey command remains the execution path for these controls. A
successful scripted native Pi journey or historical metadata is not native
session adoption, transcript access, canonical cancellation, shared Dev/Chat
RuntimeSession acceptance or live provider qualification. #1121/#1173/#1211 stay
open for those independent criteria.

The previous forward receipt at CP #1340
`06b07a35d4575740dddb60e072609457ce434bb5` used SDK 1.23.0/runtime-sdk 1.18.0/
contracts 1.23.1. Its installed/copied-install controls passed 11/11, installed-SDK
child suite 9/9 and broader joined journey 33/33 with verified owned cleanup and
scripted ports. These remain historical results; they are not relabelled as the
new tuple's execution receipt.

`source-journey.json` remains the immutable earlier CP 48e82a02 qualification at
SDK 1.22.1/runtime-sdk 1.17.2. It is not relabelled as forward evidence. The prior
attempt against CP 63c095c6 exposed the declaration-comment mismatch; CP #1340
repairs that source build compatibility while retaining the root optimization,
TypeScript 7 and the distribution ceiling. See [the detailed receipts](../../../../docs/evidence/pi-durable-lead-intents.md#published-sdk-follow-through).

The verifier requires exact registry pin/lock resolution and canonical Bun store
identity. Shared global-store installs additionally require the actual registry
archives matching locked SHA-512 and all regular payload bytes. Supply
`PI_FACTORY_REGISTRY_ARCHIVES=<directory>` with `contracts-<version>.tgz`,
`sdk-<version>.tgz` and `runtime-sdk-<version>.tgz`. It is offline and performs no
install or database operation. All prior source/archive/payload gates remain.

The current child, allowance, SDK and journey commands use the integration runner's **disposable**
mode. They refuse explicit/caller targets, reusable resources and legacy port 55432. Package proof completes before any lease, Docker or database provisioning.
The harness then checks its direct runner parent's active local lease, exact
resource identity and exclusive-claim token against the target URL. A loopback
address alone grants no permission. Every Compose operation uses the exact
repository file and unique owned project; cleanup verifies project labels and
records confirmed removal. Current test files are supported through the selected owned-runner modes only.
The historical legacy command is retired as described below; no fixture may use
the unowned legacy listener.

Supply a clean, built CP checkout at the forward pin, the exact packed
`PI_FACTORY_MANIFEST`, absolute pinned `PI_FACTORY_BUN`, and verified registry
archives. Leave database URLs unset. The runner chooses an isolated port; an
explicit `ADEA_POSTGRES_PORT` may select another owned port except 55432. The run ID may be omitted: the runner generates one and derives both the lease
and resource identity from that canonical ID. An explicit `ADEA_INTEGRATION_RUN_ID`
must be unused, and `ADEA_INTEGRATION_LEASE_DIR` must be absolute. Selected child
runs use atomic fresh-only shared-claim and lease-claim operations: any prior
record is refused under the relevant writer lock, even if its owner is dead.
Early snapshots are diagnostic, not admission authority. Reconciliation is
read-only for this lane. The project is checked again after claims and builds,
immediately before startup/DB use; an unexpected existing project is refused.
If this run did not attempt startup, cleanup retains resources rather than
removing them. Changing a stale run's port
cannot retarget its database. Existing objects are retained without cleanup.
Use a fresh ID instead; cleanup receipts remain available after success.

```sh
bun run test:integration:control-plane-child
bun run test:integration:control-plane-child-allowance
bun run test:integration:control-plane-child-sdk
bun run test:integration:control-plane-journey
```

The legacy SDK package command is intentionally retired; it is not an alternate
manual execution path.

The manifest is produced by `bun scripts/pack-pi-durable-candidate.mjs <output>`
in the clean built CP checkout; it proves package identity and installs nothing.

Files: `harness.mjs` (shared setup), `host.mjs` (CP side), `child-allocation.test.mjs` (stated
allowance), `allowance-omitted.test.mjs` (no allowance), `installed-sdk-child.test.mjs` and
`installed-packages.mjs` (installed SDK).

Missing configuration, a different CP head, or a dirty CP source tree fails the
run. The source revision in `source.json` includes CP #1041, #1116 and the child allowance merged as CP #1123. The default test
lanes do not load this directory. This source proof does not replace the verified
public-package candidate manifest required for full #1211 acceptance.

The actual services exercised are Adea's canonical intent and audience reader,
its signed service verifier, CP model selection, production lead preparation,
current child authority, production child delegation and the transactional SQLite
child allocator. Account evidence, scope policy, the tool registry/policy and the
provider transport are explicit synthetic host ports. The fixture does not
discover credentials, import Home configuration or use a live provider.

## Recorded result (2026-10-14, CP main `7d36f9bb`)

The pin is CP main commit `7d36f9bb`, the squash merge of CP #1131, which adds one test-fixture
option (`childAllowanceSource`) on top of `dbd9438` (that includes #1123, the child allowance). The
merged tree is byte-identical in content to the reviewed PR head `c68a8577` (same source digest).
It is a source revision, not a published package release. Results on a CP tree built at exactly
this commit (`bun install --frozen-lockfile`, `bun run build`):

- `test:integration:control-plane-child`: 15 of 15 pass (12 stated-allowance, 3 omitted-allowance).
- `test:integration:control-plane-child-sdk`: 7 of 7 pass.

### How a lead profile states the allowance

The lead profile is an opaque pin on Adea's side (`profileId`, `profileVersion`, `profileRevision`).
The profile definition lives in CP's catalog, and an immutable, digest-pinned published profile
version states the allowance in `definition.executionConstraints.limits.childExecutions
.budgetAllowance`. CP's plan compiler composes that with the request's constraints (the smaller
stated allowance wins; a layer that states none has no opinion). Adea does not author, restate or
cache the number. The proof now covers the whole chain with the allowance on the profile only:

- the fixture publishes the profile version with the allowance and gives the request constraints
  none (`childAllowanceSource: 'profile'`);
- the compiled lead plan pins that exact profile version and digest, read back independently from
  CP's catalog, and its allowance equals the profile's;
- the lead's attempt (reserved by CP's production root admission) leaves exactly that allowance
  unreserved, and the first child is funded with all of it;
- when the profile states none (`'none'`), the plan omits it, the lead's attempt holds its whole
  envelope, no child is funded until the lead settles, and only the balance it releases funds
  children, with nothing capping outstanding child funding below what the parent has.

The pin-to-profile-version mapping is the fixture's `profiles.resolveImmutable` port (synthetic).

The pinned lead profile states `limits.childExecutions.budgetAllowance` (half the money ceiling,
and one child context window of tokens). The lead's attempt reserves only what is left after that
allowance, so the child can be funded. The child plan states its own smaller allowance for its own
children; CP no longer compares it with the parent's. Nothing here bypasses or loosens a budget
check, and the child ceiling is still clamped to what the parent has available.

The child's runtime attempt is reserved by CP's production `DurableChildRuntimeBudgetAdmission`
(the bridge's `reserveBudget` seam), not by a reservation mirrored in this host. It checks the
delegation record, the allocator's opening receipt and the parent's funding reservation, then
reserves the child's funded budget less the allowance its own plan holds back.

### Production versus synthetic evidence

| Evidence                                                                                                                            | Source                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Adea intent, audience reader, signed service verifier, requested roles                                                              | Production Adea code over a real local PostgreSQL                       |
| CP model selection, lead preparation and dispatch, root budget admission                                                            | Production CP code (main `7d36f9bb`)                                    |
| Child delegation service, transactional SQLite allocator, ledger cap, child budget admission (`DurableChildRuntimeBudgetAdmission`) | Production CP code                                                      |
| Authority checks (admitting tool call, workspace grant, product readiness)                                                          | Production CP checks over scripted account, scope and tool-policy ports |
| Child runtime                                                                                                                       | Synthetic recorder that dedupes by idempotency key                      |
| Lead and child spending that gets settled                                                                                           | Synthetic: scripted ledger charges through the real ledger              |
| Provider transport, account evidence, tool registry and policy, the admitted tool call                                              | Synthetic host ports                                                    |
| `CanonicalDelegationRuntimeBridge` wiring                                                                                           | Built by this host; no CP composition root builds it yet                |
| Lead plan: the child allowance, via the compiler and the pinned profile version                                                     | Production CP plan compiler and catalog (the allowance is profile-only) |
| Lead plan: every other limit, and the sibling count                                                                                 | CP test fixture inputs                                                  |
| Adea pin to CP profile version mapping                                                                                              | Synthetic fixture port (`profiles.resolveImmutable`)                    |
| Adea lead product, SDK port and the three SDK packages (installed-SDK journey)                                                      | Production Adea code; registry packages from Adea's own lockfile        |
| CP control API application, service authenticator and lead service (installed-SDK journey)                                          | Production CP code; the trust record and loopback listener are scripted |

Assertions preserved from earlier rounds: authority (revoked grant, exhausted quota, before and
after allocation), budget (independent budgets, parent ceiling unchanged, exact reservations),
settlement (the allowance cases below) and retry (allocation, denial and child start add no rows
and no starts).

### Allowance limits exercised by this journey

Every allocation below goes through CP's real `delegate` service and transactional SQLite
allocator; the only scripted inputs are the spending amounts.

- Hold-back: after the lead's attempt reserved through production root admission, the lead has
  exactly its stated allowance unreserved. The first child is funded with all of it, leaving the
  parent with nothing available.
- Outstanding child funding and settled lead spending: the lead's usage reservation is then
  settled with scripted spending (1000 microunits, 10 tokens). The parent has balance available
  again, yet a sibling is refused with `BUDGET_EXHAUSTED` because the first child still holds the
  whole allowance. The refusal leaves no delegation, execution, attempt, budget or ledger row.
- Settled child spending: the first child settles scripted spending (2000 microunits, 20 tokens)
  and its budget is finalized. A sibling is then funded with exactly the allowance minus what the
  child charged, although the parent has far more available.
- Cancelled parent: the lead's attempt and execution are cancelled through the canonical
  lifecycle, and a further child is refused with no budget, delegation or ledger effect. The
  delegation service refuses it first (`DELEGATION_STATE_CONFLICT`, parent no longer running). The
  allocator's own fence (`CHILD_ADMISSION_DENIED`) and the ledger cap with the usage reservation
  settled but the attempt still running are proven in CP's tests (`tests/child-runtime-budget-admission.test.mjs`,
  `packages/usage-ledger`, `packages/database`), not here.

Passing, in addition:

- signed host-workspace denial, exact requested-role preparation without inference, and
  location/current-payer refusal without fallback;
- positive allocation: the child reaches CP's real `delegate` -> `dispatchChild` ->
  `CanonicalDelegationRuntimeBridge.startChild` path, which re-reads authority, reserves the child's
  attempt through the production admission and starts the child runtime once;
- independent budgets: the parent ceiling never changes, the parent holds exactly the child's
  ceiling as a reservation, nothing is spent, and the child's own spending and reservations never
  change the parent's attempt envelope;
- a revoked workspace grant (`CHILD_AUTHORITY_EXPANSION`) and an exhausted account quota
  (`CHILD_ADMISSION_DENIED`) each admit no child: no execution, attempt, budget or ledger row,
  parent budget unchanged, zero child-runtime reservations or starts, zero provider sends and zero
  secret resolutions;
- authority revoked or quota exhausted after allocation but before start: zero dispatch, and the
  child starts exactly once after authority returns;
- retries: a retried allocation, a retried denied allocation and a retried child start leave the
  canonical counts, both ledgers and the runtime start count identical.

### Synthetic here

- The child runtime is a recorder that dedupes by idempotency key. It is not a live Pi child
  process, so this proves admission and retry behaviour, not live-provider qualification.
- Lead and child spending is scripted ledger charges written by the host. No model request, tool
  charge or provider ever produced it, so cost accounting from real usage is not exercised.
- The provider transport, account evidence, scope policy, the tool registry/policy and the admitted
  tool call are explicit host ports. No credentials, live accounts, devices, deployments or
  packages are used.
- The bridge is built by this host. No CP production composition root builds
  `CanonicalDelegationRuntimeBridge` or passes `DurableChildRuntimeBudgetAdmission`; that wiring
  belongs to the owners of CP #1047 and #1048 and the contract is in CP #1123.
- The lead plan's other limits and the sibling count are CP test fixture inputs. The allowance is
  not: it comes from the pinned profile version (see above). The profile version itself is a
  fixture-published system profile, not a production catalog entry, so what production lead
  profiles actually state is not proven here.

### Installed-SDK consumer journey

`installed-sdk-child.test.mjs` drives the lead the way the product does. Adea's
`createLeadTurnProduct` prepares and dispatches the real PostgreSQL-backed intent through the SDK
packages installed from Adea's own lockfile, over HTTP to CP's actual control API application and
production lead service (same composition as the stated-allowance journey). The test then has CP's
host allocate a child from that same running lead and start it.

Package identity is verified before any database connection: the candidate manifest's head, clean
tree and source digest, and the three archives' hashes; then, for `@adea-ai/sdk`,
`@adea-ai/contracts` and `@adea-ai/runtime-sdk`, that the package installed in Adea's dependency
graph (a registry install, with exact pins in `apps/web/package.json`) has every file byte-identical
to the archive built from the CP head, and the same `name`, `type`, `main`, `module`, `types`,
`exports` and `files`. At `7d36f9bb`: sdk 1.18.0 (20 files), runtime-sdk 1.15.1 (77 files) and
contracts 1.21.1 (77 files), all at the candidate's versions. Only `package.json` differs: the publish step rewrites
dependency ranges and adds empty dev/peer maps. No pin, lockfile or override is changed, and the
archives are never installed. All eight lead SDK methods and their schemas are present.

Passing: preparation through the SDK with zero physical sends and zero secret resolutions; every CP
product read arriving through Adea's signed reader; dispatch (`starting` or `running`) and a
`running` status carrying the execution and attempt; the allowance on the SDK-dispatched lead's plan
equal to the pinned profile version's (request layer states none) and equal to the hold-back;
the child funded with exactly the allowance and started once (retry starts nothing twice); a sibling
refused with `BUDGET_EXHAUSTED` after the lead settles; and the lead still `running` through the SDK
afterwards.

Limits: the public SDK has no child-allowance or child-cancel operation, so the child is allocated
by CP's host (the same production delegation service) against the SDK-dispatched execution, not by
the SDK. The SDK does expose a read-only child page (`getPiDurableLeadChildren`, CP #1160). The lead
never completes here (the provider port is held), so completion and timeline publication through the
SDK are not part of this journey; the earlier installed-production-factory proof covers them
(`docs/guides/pi-production-factory-consumer-proof.md`). Not live, not TLS, not a deployment.

### Still unproven

- CP #1123's PostgreSQL suites were run by the author on a scratch local database; this journey does
  not re-run them.
- This journey runs on the SQLite allocator. The PostgreSQL allocator and child admission are covered by CP's
  own PostgreSQL integration suites (CP #1123), not here.
- Live-provider qualification, and devices, deployments, restart or publication are not covered.

Run hygiene: the host is terminated if graceful cleanup stalls; its owned disposable directory is
removed only after the process is reaped. Adea's fixture workspace is archived and its temporary
session expires.

## Child allowance boundary (CP #1136)

CP #1136 (merged as `efd457a3`, released in CP 1.104.0, `69e6e746`) adds an optional
`childAllowance` (`stated` with USD microunits and tokens, or `not_stated`) to the lead `prepare`
response. The preparation schema in the SDK is strict, so the SDK that accepts the field had to be
released and Adea bumped to it **before** the CP change is deployed. That release is out (`@adea-ai/sdk`
1.20.0, `@adea-ai/runtime-sdk` 1.17.0). Those versions describe the original
release receipt; the current forward consumer uses SDK 1.24.0/runtime-sdk 1.19.0. `child-allowance-boundary.test.mjs` prepares
and dispatches the lead through an installed SDK over HTTP to CP's control API at the pinned CP
revision (currently `source-forward.json`; historical receipts retain
`source-allowance-candidate.json`), for a profile that states an allowance and one that
states none.

Two kinds of evidence, kept apart:

- **Current consumer acceptance** (`registry`, expects `accepts`): the SDK Adea actually installs from
  its own lockfile must be byte-identical to the one CP builds at the pinned revision (every file
  but `package.json`) and must accept the field. This is the gate. It passes now, post-bump.
- **Historical legacy compatibility evidence** (`isolated-legacy-sdk`, expects `rejects`): the negative
  control for the consumer an SDK release would otherwise strand. The SDK that predates the field
  (sdk 1.19.1, runtime-sdk 1.16.1, contracts 1.21.4, pinned exactly in `legacy-sdk/`, see its README)
  was installed outside Adea's dependency graph and swapped in for that historical test
  process. It rejected the field and failed closed. That command is retired in the
  current runner; its receipts are not evidence that the old invocation remains
  executable or qualified against the current consumer.

The expectation is explicit and required, so a broken SDK cannot pass by being measured and then
excused. `PI_FACTORY_EXPECT_SDK` and `PI_FACTORY_INSTALL` have no defaults:

- `accepts`: the measured acceptance must be true, prepare must return `prepared`, the typed field
  must equal the pinned profile version's statement (or `not_stated`), a response without the field
  must still parse, a half statement must not, and **dispatch must run the lead**. Nothing is
  skipped.
- `rejects`: the measured acceptance must be false and the turn must fail closed (`blocked` /
  `RUNTIME_UNAVAILABLE`, no preparation reference, no dispatch, 0 physical sends).
- In both, the product's own SDK port must give the same answer as the suite's schema probe, so the
  install under test is the one the product really uses. A legacy install must differ from the
  candidate, or it proves nothing.
- `candidate-overlay` and the `registry` install may only be expected to `accept`; the suite refuses
  to start otherwise.

| `PI_FACTORY_INSTALL`  | What is installed                                                                                                 | Allowed expectation                          |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `registry`            | Adea's lockfile SDK, checked byte-identical to the candidate (every file but `package.json`): the current gate    | `accepts`                                    |
| `isolated-legacy-sdk` | The pinned pre-field SDK in `legacy-sdk/`, expected to differ from the candidate; the differing files are printed | `rejects`, or `accepts` to prove the failure |
| `candidate-overlay`   | The packed candidate archives in a throwaway checkout (pre-release evidence only)                                 | `accepts`                                    |

```sh
# Supply the verified forward CP source/manifest, pinned Bun and registry archives.
# Leave DATABASE_URL unset. Both commands provision only their own disposable lease.
bun run test:integration:control-plane-child
bun run test:integration:control-plane-child-allowance  # registry + accepts
```

The current allowance command uses the same strict pre-provision package proof
and safe owned-runner path as the SDK/journey commands. It explicitly requires
`registry` plus `accepts`; it does not excuse a schema rejection.

`test:integration:control-plane-child-allowance-legacy-sdk` is **retired** and
fails with `PI_LEGACY_CHILD_SDK_COMMAND_RETIRED` before dependency installation,
claims or resource actions. The old fixture pins and receipts below are preserved
as historical evidence, not a currently supported execution path. There is no
manual fixed-port or caller-database alternative. Requalifying that legacy tuple
would require a separate supported owned-runner proof.

Receipts, 2026-10-18, CP `69e6e746`, Adea `main` `0a21100a` plus the bump, Bun 1.4.3 (the repository pin;
clean `bun install --frozen-lockfile`, no lockfile change), local PostgreSQL 18 with all 59 migrations:

| Run                                                                                            | Expectation | Result                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `registry`: Adea's lockfile (sdk 1.20.0, runtime-sdk 1.17.0, contracts 1.21.4)                 | `accepts`   | 8 of 8 pass, twice, both modes: `differingFiles: []`, `prepared`, typed field equal to the profile statement, dispatch runs                                                                                  |
| `isolated-legacy-sdk` (sdk 1.19.1, runtime-sdk 1.16.1, contracts 1.21.4)                       | `rejects`   | 8 of 8 pass, twice, both modes: `blocked` / `RUNTIME_UNAVAILABLE`, 0 physical sends; seven files differ (runtime-sdk `dist/pi-durable-lead.*`, sdk `dist/operations.d.ts*`, `openapi/control-plane.v3.json`) |
| **negative** `isolated-legacy-sdk`, `accepts`                                                  | `accepts`   | **fails** (6 of 8): the acceptance, typed-field and dispatch assertions                                                                                                                                      |
| **negative** `registry` or `candidate-overlay`, `rejects`; or no expectation / no install kind | -           | the suite refuses to start (`CANDIDATE_OR_RELEASED_SDK_MUST_BE_EXPECTED_TO_ACCEPT`, `PI_FACTORY_EXPECT_SDK_REQUIRED`, `PI_FACTORY_INSTALL_REQUIRED`)                                                         |

Earlier pre-release evidence, at the draft head `d0cc27c3` (2026-10-14, sdk 1.18.0, runtime-sdk
1.15.1): the packed candidate archives in a throwaway checkout (`candidate-overlay`) passed 8 of 8
twice, and a candidate whose runtime-sdk lacked the field, with a matching manifest, failed the
`accepts` assertions with `installedAccepts: false`. That overlay was never evidence about Adea's
lockfile or a release; the registry gate above replaces it.

The suites below (`child`, `child-sdk`, `journey`) pin older CP revisions and package versions and
are tracked separately; this section's commands do not depend on them.

## Historical lead-to-child journey receipts (#1173)

This section preserves the earlier receipt and its then-current tuple. It does
not describe the current lockfile or authorize a fixed-port target. The supported
current command uses `source-forward.json` and the owned runner as described above.

One workspace lead, one direct topic, one pinned BYO selection, one real Pi child and one logical
outcome, through Adea's production lead product and the installed SDK, over HTTP to CP's actual
control API, against **CP release `48e82a02`** (1.114.1), the merge commit of CP #1299
(`source-journey.json`). It carries the governed child dispatch qualification (CP #1134), the
production child bridge builder and `PiChildTerminalSettlement` (CP #1137). The installed SDK comes
from Adea's lockfile (sdk 1.22.1, runtime-sdk 1.17.2, contracts 1.23.1) and
is compared, file by file, with the packages that revision builds (the same three versions) before
any database connection is opened. Every file is **byte-identical**, so there is no allowed drift:
the gate (install kind `registry`) fails on any differing or missing file, a changed load field or a
floating range. `journey-identity.test.mjs` is the executable negative control: it copies the real
installed packages into a throwaway tree, tampers with the copy (a changed byte in contracts and in
the lead contract of runtime-sdk, a missing file, a changed `main`, a `^` range) and requires the
same gate to refuse each one. A stale install (an older SDK/contracts than the lockfile pins) fails
the gate until `bun install --frozen-lockfile` is run; an earlier revision of this branch recorded
its drift hashes from such a stale install.

Provenance for this pin: CP release 1.114.1 (`48e82a02`, CP #1299) has `@adea-ai/contracts` 1.23.1,
`@adea-ai/sdk` 1.22.1 and `@adea-ai/runtime-sdk` 1.17.2 in `packages/`. Packed from a clean, built
checkout there, the three archives are byte-identical, file by file, to the registry packages Adea's
lockfile installs (the unmodified identity gate, run locally; no receipt for it is recorded in `RECEIPT.md` yet). The earlier pins `bda8b852`
(1.106.6), `69e6e746` (1.104.0) and `7d36f9bb` stay in this file as the history of the earlier runs.

This is a published CP release revision; the release-parity gap described earlier (a published CP
release carrying #1123 and #1131 and an Adea bump to it) has since been closed. See `RECEIPT.md`
for the recorded run and the exact prerequisites; the lane is opt-in and is not wired into CI.

```sh
# Current execution: verified source-forward CP checkout/manifest and registry archives.
# Leave DATABASE_URL and ADEA_INTEGRATION_RUN_ID unset for a fresh owned target.
bun run test:integration:control-plane-journey
```

Architecture: Adea's real PostgreSQL; a CP host process (`host-journey.mjs`: CP's production Pi lead
factory with the governed `delegate_child` tool, a scripted provider transport with named gates, no
live provider and no credential); and Adea's operations as separate OS processes
(`journey-driver.ts`) that build the product from nothing but PostgreSQL and the CP address. A fault
named in `JOURNEY_FAULT` SIGKILLs the driver at one boundary, so the next run is a real Adea process
restart. CP's side is reopened **in-process only** (`reopen`): CP's fixture cannot reopen its
composition in a new OS process, so CP process-restart recovery is **not** claimed.

| File                                      | Proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `journey.test.mjs` (6)                    | An accepted message, snapshot, status and progress start nothing. Prepare discloses the payer with no inference and replays as the same preparation. Dispatch runs the lead once; the child is allocated, funded and started once. The exact answer bytes are published once with the identity chain intent, execution, attempt, native session and child. Retries and a CP reopen change no durable row. An ordinary direct message creates no intent or CP work.                                      |
| `journey-recovery.test.mjs` (7)           | Prepare reply lost (SIGKILL); dispatch accepted by CP but lost to Adea, recovered by lookup with no second dispatch; a process killed while CP's child acceptance is in flight with the child's provider send held (no durable row, message or CP work moves; a restart reads the same binding and exactly one child start); terminal receipt lost; killed inside the publication transaction (nothing published); killed after commit (same message, same digest on every retry). Counters at the end. |
| `journey-identity.test.mjs` (6)           | The package identity gate: the real lockfile install passes with no allowed drift, and a changed byte (contracts, runtime-sdk lead contract), a missing file, a changed load field or a floating range in a tampered copy is refused.                                                                                                                                                                                                                                                                   |
| `journey-automatic-recovery.test.mjs` (1) | With a short test-local periodic interval (`PI_FACTORY_PERIODIC_RECOVERY_MS`), CP's periodic recovery pass alone settles the child cost and delegation, and `delegation.completed` is published once at revision 1. A later window of periodic passes leaves the publication record unchanged. The test requests no scan, reopen or settle. It does not check lead terminal accounting, which this composition runs only in the periodic pass and does not expose.                                      |
| `journey-authority.test.mjs` (8)          | A lead stop retried from a new process is one CP stop, does not cancel the child, and an acknowledgement is not termination. CP's publication authority withdrawn: result withheld, then published once when restored. A stop after completion is refused and changes nothing. A revoked audience gets no result and no projection.                                                                                                                                                                     |

Results at the final head (Bun 1.4.2, Node 22.22.0; scripted provider, synthetic accounts):

- 26 pass, 0 fail at CP `0a453d8` (`bun run test:integration:control-plane-journey`); recorded in
  `RECEIPT.md` with versions, digests and prerequisites.
- 27 pass, 0 fail on Adea main `52548ed0` (after #1500), against CP `69e6e746` (CP release 1.104.0,
  the historical `source-journey.json` pin), Bun 1.4.3 and PostgreSQL 18.6 on a disposable cluster;
  recorded as run 4 in `RECEIPT.md`. The test host sets CP's periodic recovery interval to
  2,147,483,647 ms by default, which is beyond any test duration, so the periodic pass does not run
  during the manual-scan stages. This is a test-host setting only; production keeps CP's 30 s
  default. `journey-automatic-recovery.test.mjs` sets a short test-local interval to observe that
  pass alone.
- **Run 5 is blocked, not passed:** on Adea main `043425c5a` (the #1580 pins: sdk 1.20.1, contracts
  1.21.6, runtime-sdk 1.17.1) with `source-journey.json` repinned to CP release 1.106.6 `bda8b852`,
  Bun 1.4.4 and PostgreSQL 16.15 on a disposable cluster, the lane stopped in `beforeAll` at the
  identity gate's installed-root path assertion before a single journey test ran (0 pass, 12 fail):
  Bun 1.4.4 resolves the installed packages into
  `~/.bun/install/cache/links/@adea-ai+<name>@<version>-<hash>/…`, which the gate's
  `node_modules/.bun/@adea-ai+<name>@<version>/node_modules/` pattern refuses. The byte identity
  the gate never reached was proven separately (174 files, all equal); details and the exact
  assertion are recorded as run 5 in `RECEIPT.md`. Nothing in this lane is claimed passing at run 5,
  and the new child-acceptance crash test has not executed.
- Counters at the end of the recovery journey: CP canonical commands 1, executions 2 (lead, child),
  attempts 2, budgets 2; physical provider sends 3 (lead 2, child 1); child starts 1, executor
  calls 1, funding writes 1, one reservation `runtime-attempt:<childAttempt>`; one
  `delegation.completed` publication (revision 1); one intent, one published Adea message.

### Defect found and fixed in Adea

CP binds a command's idempotency key to a digest that includes the envelope `issuedAt`. Adea minted
a fresh `issuedAt` for every attempt, so any retry of prepare, dispatch or cancel after a lost reply
(or from a new process) was refused as `PI_LEAD_COMMAND_CONFLICT`, surfacing as
`RUNTIME_UNAVAILABLE`. Only the unit fakes and in-process replays ever saw success. Adea now sends the
intent's immutable creation time as `issuedAt` for prepare and dispatch, and the stored
`cancel_requested_at` for cancel (`LeadRuntimeAuthority.admittedAt`, `commandEnvelope({ issuedAt })`).
CP is unchanged and accepted the older instants. Failing-first unit tests are in
`lead-turn-composition.test.ts` and `lead-turn-runtime.test.ts`; the joined recovery and stop suites
exercise it with real process restarts.

### Behavior the proof recorded (not designed here)

- The lead finishes after it _starts_ the child; the child's outcome is a separate record. The lead's
  answer text does not carry it.
- Lead stop never cascades. With the lead running and the child's provider request in flight, a lead
  stop left the child `running` and CP's delegation record not terminal (`dispatched` or `running`, depending on when CP's progress scan last ran). CP holds a lead stop open
  while the provider call is in flight, so the first reply can time out; the retry returns
  `cancelling`.
- An acknowledged stop is not termination: the lead was still `cancelling` after its provider call
  was released.
- Child cancellation exists only as CP's host-side `cancelChildren` (not on the public lead contract
  or in Adea). The delegation record became `cancelled` while the child's native session was still
  `running`, and became `unknown` once its request ended.
- A stop pressed after the lead completed is refused by CP (`RUNTIME_UNAVAILABLE`); the published
  answer and the child are untouched. A stop requested before the answer exists does not by itself
  suppress a later published answer if CP reports the lead completed.
- A member removed from the audience is refused outright on every read and retry (no projection, no
  result); a result whose CP publication authority was withdrawn is withheld with
  `PUBLICATION_WITHHELD` and published once, exact bytes, after it is restored.
- CP settles the child on its own recovery interval after the terminal states: the retained child
  cost state moves `reserved` to `settled` (revision 1 to 4) and the usage ledger grows (14 to 21
  rows) roughly ten to twenty seconds later. Counter and replay comparisons therefore wait for the
  terminal accounting receipt (`costState: settled`, delegation `completed`) and then assert that
  the complete ledger, usage rows included, and the cost-state revision are unchanged by scans, a
  CP reopen, retried commands, crashes and refused reads. Only the transient "no new CP work"
  snapshots taken while the child is in flight leave usage rows out.

### Not proved (acceptance stays open on #1173)

- **Child cancel and approval response have no public interface.** CP's public lead contract has a
  read-only children operation (`pi-durable.lead.children`, CP #1160, in the pinned SDK 1.20.0),
  which returns child status, input state and outcome. A child's approval can therefore be surfaced
  through `awaitingInput`, which is observation only. A child approval cannot be granted or
  responded to: there is no child cancel or approval-response operation, so Adea cannot cancel a
  child or respond to a child approval. This journey does not exercise the read: the child result
  was checked from CP's own records only. The product route (`lead-turn-children`) and its tests
  cover the read separately. The child-state view is not drawn in this journey's proof. The
  `design-consolidation/changed-views-1173-lead-child-states.md` note this section once cited is not
  in the repository.
- **CP process restart.** CP is reopened in-process only.
- **Revocation inside the publication transaction.** The audience fault revokes before Adea's next
  audience check, so Adea refuses before the transaction; the in-transaction recheck is covered by
  the existing publication tests, not by a process fault here.
- **Handoff target / one RuntimeSession across Dev and Chat.** The harness admits no handoff target,
  so the shared-RuntimeSession path is not exercised by this journey.
- **Released packages.** The CP revision is merged but unreleased, and Adea's lockfile packages
  are byte-identical to its build, but that build is unreleased; this is not evidence about a
  release or a live provider.

## Remaining dependencies

- Repin `source.json` to a published CP release once one carries #1123 and #1131 (CP main
  `7d36f9bb` is a source revision). Neither changed a published package's version, so the installed
  SDK checks above do not depend on it.
- Backend contract: CP #1136 (merged as `efd457a3`, released in CP 1.104.0) adds an optional
  `childAllowance` to the lead `prepare` response, and Adea is on the SDK that accepts it. See
  "Child allowance boundary" above. The older proofs stay pinned to the merged `7d36f9bb`, which
  predates the field. Adea has not shipped any display of it: that needs a persistence change (the
  prepare record has no JSON column), a line beside the payer confirmation and the canvas update. Authoring and publishing production lead profile
  definitions with a stated allowance is CP catalog work, not Adea's.
- Open design point from CP #1123 (CP-owned): whether a child's plan ceiling must fit within the
  parent's stated allowance.
- No CP composition root builds `CanonicalDelegationRuntimeBridge` or passes
  `DurableChildRuntimeBudgetAdmission`; that belongs to the owners of CP #1047 and #1048.
- Live-provider qualification, the Pi child process, and native tool-originated delegation
  (`delegate_child` from a real model call) over the installed SDK path.
- CP935's session/task/generation binding and preparation-target work remains
  separately owned. This proof does not modify those paths.

#1211 remains open; its UI and independent-session acceptance belong to their existing owners.

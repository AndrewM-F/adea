# Database package

`@adea-ai/db` is Adea's server-only PostgreSQL boundary. Its public entry point imports
`server-only`. The one subpath, `@adea-ai/db/config`, parses and checks connection URLs. Browser,
mobile, and desktop code must use API contracts from `@adea-ai/api-client` and cache/query behavior
from `@adea-ai/data`.

## Schema conventions

- Organize schemas by domain (`workspaces.ts`, `events.ts`), not one file per table.
- Use UUID primary keys, `timestamptz`, snake_case SQL names, camelCase TypeScript names, and
  typed JSONB payloads.
- Model lifecycle state with PostgreSQL enums and database constraints. `deleted_at` is reserved
  for domains whose retention rules require soft deletion.
- Put foreign keys, uniqueness, checks, and query-path indexes in the Drizzle schema so they are
  represented in reviewed SQL migrations.

## Connections and transactions

`createDatabase()` opens a client and returns its `close()`. The web server opens one per request,
reuses it inside that request and closes it with the request scope; a script opens one and closes it
before it exits. Runtime code uses `DATABASE_URL`; migration commands require the unpooled
`DATABASE_MIGRATION_URL`.

Use `inTransaction()` for a domain mutation that must atomically append a `WorkspaceEvent` or an
outbox/inbox record. Pass the transaction object through repository helpers; never fall back to a
process-global connection inside a transaction.

Use `inReadSnapshot()` for multi-statement product reads that resolve authorization separately
from their result rows. Root connections run in a read-only `REPEATABLE READ` transaction; a
caller-supplied transaction is reused only at `REPEATABLE READ` or `SERIALIZABLE` isolation. A
weaker transaction fails closed before the read callback runs; its isolation and locks are never
changed.

`createUserWithAuthIdentity()` creates the stable `User` and provider identity in one transaction.
Resolve sessions with `findUserPrincipalsByAuthIdentity()` and pass only the returned user
`PrincipalRef` into authorization code. Provider subjects are authentication keys, never domain
user IDs or workspace foreign keys.

## Retention gate

`src/retention-policy.ts` holds the per-category retention rules and the pure deletion gate. No category has a period: Adea deletes nothing because of its age. Cleanup uses
`UNSET_RETENTION_PERIODS` unless the caller passes periods, so the gate refuses every deletion by default.
Verified completion needs trusted delete and read-check receipts for every required coverage kind.
Durable holds, deletion authority, and cleanup receipts live in `retention_*` tables. `src/retention-cleanup.ts` composes the gate over them. Both are described
in the [retention policy guide](https://adea.dev/docs/reference/adea/retention/).

## Migration workflow

1. Change the domain schema and add or update tests.
2. Run `bun run --cwd packages/db db:generate -- --name=<short-name>`.
3. Review the generated SQL and snapshot. Never edit a migration after it has been applied.
4. Run `bun run --cwd packages/db db:check`.
5. Against an isolated database, run `bun run --cwd packages/db db:verify`.
6. From the repository root, run the canonical `bun run test:integration` lane.

`db:verify` is the repository's guarded migration runner: before invoking
Drizzle, it compares the existing migration ledger with the journal's SQL
hashes and timestamps. It refuses ambiguous or moved applied migrations,
non-increasing journal timestamps, and pending entries at or below the ledger's
applied timestamp high-water mark. Set `DATABASE_MIGRATION_TARGET` to a journal
tag to stop after that migration. The `db:migrate` package command is the same
guarded runner. Calling Drizzle's migrator directly bypasses the preflight, so
do that only in disposable test fixtures.

The integration test for that preflight runs in the root
`bun run test:integration` lane and the package's
`bun run --cwd packages/db test:integration` script. Both use
`run-with-capture-provisioning.ts` to start a disposable PostgreSQL instance and set
`MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL`. Run directly, the test fails unless you
supply a disposable database URL yourself.

The root and package integration runners build the `types` and `auth` packages
before running the database tests, so a fresh checkout needs no previous
workspace build.

Migrations are expand-first: add a shape in one merge, and remove the old one in a later merge, once
no released version reads it. In production a merge to `main` applies pending migrations before it
deploys the code; see [database operations](../../docs/database-operations.md).

Production rollback is forward-only: deploy an application rollback while the expanded schema is
compatible, then add a reviewed corrective migration. Point-in-time restore is for data-loss
recovery, not routine schema rollback.

## Requested models

A lead intent keeps the lead and child models a person asked for in an immutable, nullable
column. When nothing was asked for, the workspace's role defaults apply; a changed choice on the same
message or idempotency key is refused as a conflict. Child agents never inherit the lead's choice. Child
overrides require canonical child admission owned by the Control Plane.

The requested references reach the Control Plane only through the authenticated lead-product evidence
endpoint (`requestedModelSelections`); the public prepare request stays `{ intentId }`. The Control
Plane validates the workspace, target and readiness, and pins the selection from that evidence. A
prepared model that differs from the requested lead reference is refused (`REQUESTED_MODEL_MISMATCH`)
and never falls back to the workspace default.

## Permanent workspace deletion

No workspace can be deleted permanently yet. `beginWorkspaceDeletion()` and `deleteWorkspace()` are
owner-only, check the current workspace name and version inside their transaction, and then
fail closed with `workspace_deletion_cleanup_required`, because they need a server-owned check that
local cleanup is complete and none exists. No caller flag, trusted desktop header, owner credential or
`deletion_requested_at` timestamp proves it. The personal workspace can be neither deleted nor
archived, including through a direct helper or a retry; any other workspace can be archived.

- A deletion that was already requested stays visible and frozen. Retries keep the cloud root and the
  local data.
- A `workspace_deletions` receipt keeps the owner, id, creation key and deletion time, so a retry is
  safe and an old creation key cannot be used again. A receipt counts only when the cloud root is
  absent. Both guest claim paths move receipts to the target account.
- Creation, bootstrap, deletion and guest claim transfers serialize on the owner row.
- `control_plane_used_at` records that a workspace has Control Plane state. Mutating Control Plane
  credentials set it before a token is issued, and only when no deletion is pending. A used or
  unverified scope, a registered runtime node, and a queued, running or review task are further reasons
  to refuse.
- Native recovery cleanup resumes only on fresh owner proof that a cloud root is already deleted. A
  `cleanup_pending` answer never authorizes archiving, a local purge or removing an identity.
- The cascade that `deleteWorkspace()` would run is unreachable. It removes memberships and
  authorization audit rows explicitly, and the root's foreign keys remove the rest. Its tests use
  disposable raw SQL fixtures.

## Personal workspace bootstrap

`ensureBootstrapWorkspaces()` gives every signed-in user and guest one personal
root, initially Home with a home icon and the established app defaults. The
immutable settings boundary never accepts `isPersonal`. A partial owner unique
index and active-root constraint prevent duplicate personal identities or
archive/pending states. Additional creation produces a box icon and empty data,
appends to the member's list, and never seeds accounts, projects or agents.
The caller's canonical personal workspace is always first in list, reorder and
bootstrap results, even after renaming or when historical membership positions
put it last. Optional workspaces retain their relative order. Bootstrap's default
is the personal identity rather than list position; reads preserve saved positions.

Claiming a guest workspace into a new account keeps the guest's root. Claiming it into
an existing account keeps the account's root and adds the guest workspace as an additional
one. A workspace whose `claimed:<id>` metadata cannot prove that it was personal is kept as an
additional workspace, and bootstrap creates a separate Home once. Bootstrap never connects a
provider account.

`reorderWorkspaces()` locks the member's user row, requires the complete live list
with no duplicates or foreign IDs, and updates only that member's positions. It
normalizes valid submissions to put the caller's personal root at position zero
while preserving the submitted relative order of optional workspaces. Another
owner's personal workspace is optional in the caller's list. Validation precedes
normalization, so a missing root or foreign ID is still refused. It
shares the creation/claim lock, and neither modifies workspace versions nor
changes another user's membership order.

## Project-state promotion and channel provenance

`promoteProjectState()` is the one explicit archived-to-active transition. It
requires the caller's confirmation and the exact observed `version`, holds
the project row lock, wakes only the channels the project-archive cascade
slept, and appends `project.restored` / `channel.restored`. The pure
`decideProjectStatePromotion` refuses missing, foreign, soft-deleted,
already-active, stale and unconfirmed calls with typed reasons; visibility is
carried through unchanged.

The project revision is the integer `projects.version`
(`DEFAULT 1 NOT NULL`, `CHECK (version > 0)`). Every project-row mutation
(update, archive, soft delete, reorder, visibility change and promotion) increments
it atomically. `ProjectSummary.version` exposes it, through the one `projectSummary`
mapper. A non-safe-integer, zero, negative or mismatched `expectedVersion` refuses
with `promotion_stale`; timestamps are display-only. The membership tables keep their own operation
contracts and are not part of the project-row revision.

Channel archive provenance is explicit in `channels.archive_source`:
`project_cascade` marks the channels a project archive slept, `individual`
marks an explicit channel archive (and the default for historical rows).
Promotion restores exactly the cascade set; a channel archived on its own is
never revived. `archiveProject`, `softDeleteProject` and
`promoteProjectState` share `archiveProjectChannels`/`restoreProjectChannels`,
which lock the project row first and the project's channels in id order, then
compare-and-swap each channel `version`, so a concurrent write rolls the whole
transaction back instead of losing an update.

`management_authority_consumptions` records each management authority that has been used. See [Management operations](https://adea.dev/docs/reference/adea/management-operations/).

## Handoff targets

A lead turn intent can name the exact direct session it coordinates: `lead_turn_intents.handoff_target_session_id`, `handoff_target_generation`, `handoff_target_task_id` and the `handoff_target_attempt` ordinal. The four are all set or all null, and a partial unique index lets one workspace channel hold at most one intent per target session, generation and attempt. A fresh request for a context whose newest runtime completed or failed admits a successor with the next attempt and leaves the predecessor untouched; any other runtime state recovers the retained request. A target is retained only for requests carried by the authenticated desktop-host channel.

## Group channel write admission

A grant-gated group channel admits a user's writes only while that user's group
admission is live, and an Agent's writes only while its enlistment is effective.
User admission is decided on trusted time read after the channel row lock
(`decideGroupTurn`, the same rule the fenced group post uses).

- The fenced group post (`postGroupChannelMessage`) and `createLeadTurn` decide
  before the write and again after the nested write, in the same transaction. A
  denial rolls back the message, intent and event together.
- The generic `createMessage` path checks a group **user** sender's membership
  and live admission before its awaited writes and again after them, inside the
  same transaction. The second check also covers the idempotent-replay branch. A
  lapse during a wait throws `Channel unavailable` and rolls back the message,
  mentions, event, frontier and task reopen.
- Fenced callers use `createMessageInGroupFence`, which is package-internal and
  is not re-exported from the package index. It skips only the user re-checks
  above, because those callers already prove admission at their own clock.
- A group **agent** sender (for example the lead's publication through
  `createRuntimeResultMessage`) re-proves its active standing and effective
  enlistment after the awaited writes too, including the idempotent-replay
  branch. The enlistment row is locked for both checks, so a revocation
  serializes with them. A lapse denies with `Channel unavailable` and rolls back
  the same effects as a user lapse.
- No group admission applies to a **system** sender, which has its own validation.
- The Agent's `lifecycle_state` is re-read after the writes, not row-locked, and
  this is not a write authorization race. A new message appends its
  `message.created` event, which takes the workspace's
  `workspace_event_sequences` row before the post-write check. An archive
  appends `agent.archived` through the same row. So an archive either commits
  before that check, which denies the write, or waits until the write commits,
  and is then ordered after it. No Agent row lock is taken, because a lock placed
  after the sequence row deadlocks against an archive.
- The one read-only window is an idempotent replay that reopens no task. It
  appends no event, so its post-write read can precede an archive's commit. The
  replay then returns the existing message, a read linearized before the
  archive. It authorizes no new write.
- A lead's publication holds the lead Agent row `FOR SHARE` for its whole
  transaction (`lockAuthority`), and a lead cannot be archived at all
  (`archiveAgent` refuses leads).

Publication checks run on the publication transaction. `publishLeadTurnResult`
passes that transaction to its `assertCurrentGrant` callback, and
`publishGroupLeadResult` reads and locks through it, including the linked
artifacts (held until the publication commits). Its pre-service checks each
check out and release a connection in turn, and the service transaction holds
exactly one. A publication never waits for a second connection while holding
its own, so a bounded pool cannot starve it.

Tests: `packages/db/tests/integration/group-channels.test.ts` (a grant or
enlistment lapsing during a waiting generic write, and during a waiting
idempotent replay, for both a user and an Agent sender; and group publication on
one- and two-connection pools, covering replay, a lapse at the check, a deleted
artifact link and concurrent publications).

## Group Agent enlistment authority

Creating a group or replacing its roster requires the caller to hold
`workspace.update` in both the host workspace and each enlisted Agent's
canonical source workspace. The source is resolved from the Agent row, never
from the grant's claimed workspace. The transaction locks the source membership
and workspace while checking the shared workspace authorization policy, then
locks the canonical Agent row `FOR SHARE` and rechecks its source and lifecycle
before writing the grant. These locks remain through commit, so concurrent
membership changes, workspace archive, and Agent archive order before or after
the enlistment. Authorized cross-workspace enlistment remains supported;
unauthorized or unknown Agents return the same unavailable response. This Agent
row lock applies to enlistment writes; the message write-fence lifecycle check
above keeps its separate event-sequence ordering.

Permanent deletion fails closed before it removes a membership or an Agent, so nothing
in this lock protocol deletes a row. If deletion is enabled later, review its cascade against
enlistment's lock order (source membership, workspace, Agent): taking those rows in the
inverse order could deadlock with an enlistment.

## Legacy group-audience quarantine

Migration `0058_legacy_audience_quarantine` recorded the group participants
whose audience could not be proven from canonical workspace state: a source
row from another workspace, a non-active group, a user without current
workspace membership, or a missing/wrong-workspace Agent. Each record holds the
original `channel_participants` row identity and a UTC microsecond digest,
source workspace and classification provenance, plus counts and a digest of
the derived authority withdrawn for that principal. The source participant
row is preserved. Only that principal's group admission and its user audience
or Agent enlistment grant were withdrawn; shared grants were left untouched.
Do not drop quarantine records, or recreate withdrawn grants from the retained
participant rows alone.

Quarantine rows are internal admission-denial and migration-provenance evidence,
not portable workspace content. The portable table-classification policy
places them under the `authority_grants` exclusion; exports do not
reveal quarantined identities, source digests or the presence of ambiguous
legacy audiences. This export boundary is separate from migration snapshots.

The migration snapshot (format v4) registers `legacyAudienceQuarantine` separately
from portable export. It records the quarantine identity, source participant
identity and digest, classification reason/profile/timestamps, withdrawn
counts, and withdrawal digest. Older formats are rejected as incompatible
and cannot compare as equivalent; a capture from a schema before 0058 marks the
family `unknown` with `schema_absent`. Product admission and history readers
exclude quarantined identities even if stale derived rows are restored. Runtime
writes cannot mutate quarantined source or provenance rows, and INSERT/UPDATE
guards prevent backfill or roster APIs from re-admitting them. Those guards
have no session-setting or table-owner exemption.

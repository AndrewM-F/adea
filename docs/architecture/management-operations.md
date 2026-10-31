# Management operation routing

- Status: Implemented, M14.03.1 (adea-ai/adea#1215).
- Scope: how the human HTTP controls share one authorized management surface
  for configuration, memory, projects, worktrees and sessions, and how
  authority and revision checks are enforced before any effect.

## Why

The parent slice (adea-ai/adea#1176) requires that a management change cannot
take a second, unchecked path. Every cloud management control routes through
one gateway and one operations object.

## The inventory

`packages/types/src/management.ts` is the closed catalog. Each operation names:

- its **domain** (`config`, `memory`, `project`, `worktree`, `session`) and
  **surface** (`cloud` or `device`);
- the exact **existing API** it executes through (`web` handler, desktop bridge
  method, or a `dev.*` Dev Runtime registry operation);
- its **workspace permission** (cloud) or Dev Runtime **capability** (device);
- its **revision** anchor (`workspace_version`, `workspace_order`,
  `memory_revision`, `project_order`, `project_revision` — the integer
  `ProjectSummary.version`, `worktree_generation`, `session_generation`,
  `plan_digest`), **confirmation** style (`none`, `explicit`, `plan_commit`),
  **audit** surface and **recovery** contract;
- the callable state per **lane** (`web`, `desktop`), where every unsupported
  lane carries one of the typed reasons below.

An operation the catalogue does not name is classified, not dereferenced. The
membership test is an own-property test of the catalogue, so a mistyped id, a
stale client or a name inherited from the prototype (`toString`, `constructor`)
is refused with the typed `not_implemented` reason on every lane, and the
gateway returns that refusal before it authorizes or executes anything.

## The gateway

`apps/web/src/server/management-gateway.ts` is the single enforcement point.
It refuses an operation that is not callable on the web lane, authorizes the
caller's user principal through the shared authorization API, and re-runs the
authorization check **after** that await, so a membership revocation during
the wait stops the effect. Every authorization and executor failure is
projected to a bounded typed failure.

`apps/web/src/server/management-operations.ts` binds each callable operation to
its existing database function. The HTTP routes construct the operations
object through `applicationManagementOperations()` in
`apps/web/src/server/management-composition.ts`.

The production composition also enforces the catalog permission inside the
mutation/event transaction. `withWorkspaceManagementAuthority` locks the
workspace first (including its lifecycle), then reads the actor membership
with `FOR SHARE`, which conflicts with deletion and non-key role updates.
A revocation committed before acquisition denies the effect; an effect that
acquires valid authority first holds revocation until commit or rollback.
All supported cloud management executors receive that transaction; their
existing transaction wrappers create savepoints on the same connection.
The generic query-layer project/editor policies remain unchanged for other
callers. Reopen retains its owner-only executor policy and is the sole binding
that permits an archived workspace.

## Canonical project revision (#1218)

`projects.version` is an additive integer (`DEFAULT 1 NOT NULL CHECK (version >
0)`), `ProjectSummary.version: number` is on every read, and every project-row
mutation, reorder included, increments it atomically. Promotion and restore
require a positive safe-integer `expectedVersion` plus `confirmed: boolean`.
Timestamps remain display data and are never the CAS token.

`packages/types/src/management.ts` declares `project_revision` as the integer
version and lists `project.promote` with `promoteProjectState`, explicit
confirmation, `version_conflict` recovery and `workspace.update` permission.
`packages/db/src/projects.ts` increments the project version for row
mutations, while `project-state-policy.ts` owns the canonical project/channel
lock and compare-and-swap transitions.

## Typed refusals

Unsupported lanes: `device_required`, `not_implemented`.

## Regression coverage

- `packages/types/tests/management.test.ts` — catalog, generated registry
  bindings and lane classification.
- `apps/web/test/management-gateway.test.ts` — authorization before and after
  the await, late-authority denial, unknown and device-only refusal, bounded
  error projection.
- `apps/web/test/management-operations.test.ts` — executor wiring and
  permissions, conflict and version/order contracts, dedicated confirmation
  operations.
- `apps/web/test/management-routing-boundary.test.ts` — no API route imports a
  management database function directly.
- `apps/web/test/project-promotion-management.test.ts` pins the explicit
  `project.promote` path: `workspace.update` authorization, exact revision,
  typed stale-revision projection and unconfirmed refusal.
- `packages/db/tests/integration/management-workspace-authority.test.ts` —
  the in-transaction workspace and membership authority.

## Remaining boundary

Device-local operations still run only through the authorized device host.

# #1178 canonical group grant qualification — 2026-10-26

## Disposition

The group grant implementation is already merged. This qualification adds no second conversation
engine and no new grant capability. **Keep #1178 open**: the disposable database evidence below
qualifies the product authorization boundary, not complete conversation+Agent runtime isolation or
foreign-Agent physical execution. At this checkpoint, Adea #1171 and #1174 are closed; dependency
[control-plane #932](https://github.com/adea-ai/control-plane/issues/932) remains open.

The source under test is Adea `46cf5a663974c8c7cdf8b18b56e44ce15c18e9ff`. No runtime source was
changed for the run. Bun 1.4.4, Node 24.21.0 and PostgreSQL 18 were used in a disposable local clone.
The PostgreSQL cluster was created for this run, bound only to loopback, with an empty database;
canonical `db:verify` applied **65 migrations** and verified an identical second-pass history.
Tests created actual canonical authorization rows in that database. No inherited database URL,
production grants, operational sharing, provider execution or native history copying was used.

## Existing merged implementation

| Slice                                                                       | Merged evidence                                                                                        |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Pure audience/participation policy and atomic durable creation              | [#1192](https://github.com/adea-ai/adea/pull/1192), [#1232](https://github.com/adea-ai/adea/pull/1232) |
| Server-issued grants from qualified selections                              | [#1423](https://github.com/adea-ai/adea/pull/1423)                                                     |
| Bounded revoke and earlier-history/summary commands                         | [#1553](https://github.com/adea-ai/adea/pull/1553)                                                     |
| Canonically authorized standing projection and foreign-Agent candidate read | [#1554](https://github.com/adea-ai/adea/pull/1554), [#1555](https://github.com/adea-ai/adea/pull/1555) |

## Fresh canonical-row results

The following eight integration files passed together: **226 tests, 998 assertions, zero failures,
zero skips**. The evidence includes positive controls alongside denials; a blanket denial does not
satisfy the tests.

| Acceptance property                                              | Exercised files and observable boundary                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant-bounded atomic group creation                             | `group-channels.test.ts`, `group-grant-issuer.test.ts`: complete canonical roster/admissions, invalid or cross-tenant roster zero writes, idempotent concurrent creation, qualified source authorization, stale roster refusal                                                                |
| Join-point history and explicit audience-aware earlier sharing   | `group-channels.test.ts`, `group-standing-product-boundary.test.ts`, `group-standing-read-model.test.ts`: fresh admission frontier, separate history and summary scopes, revocation, search/inbox/events/read-state visibility, stale/revoked/expired/revision-mismatched standing denied     |
| Qualified stable Agent identity and product authority separation | `group-agent-candidates.test.ts`, `group-turn-coordinator.test.ts`, `group-channels.test.ts`: same-name Agents retain source labels and IDs; authorized foreign enlistment is explicit; spoofed or ungranted source access denies; unrelated private direct context remains readable          |
| Immediate future-read/turn revocation and held late publication  | `group-channels.test.ts`, `group-turn-product.test.ts`, `group-lead-cancellation.test.ts`: current row checks, concurrent revoke/write ordering, frozen grant revision across retries, stale/revoked/legacy/conflicting binding holds, independent retained intent/job/cancellation lifecycle |

A second run of `lead-source-product.test.ts` and `lead-source-lock-order.test.ts` passed **13 tests,
36 assertions, zero failures, zero skips**. This exercised the existing candidate source reader's
canonical actor/source/host authority, expiry after awaited verification, revocation locks, and
canonical reorder lock order. See [the source lock qualification](1178-source-lock-order-qualification.md).

`lead-source-contract.test.ts` plus `lead-product-reader.test.ts` passed **15 tests, 65 assertions,
zero failures, zero skips**. The source contract fixture was installed by the normal setup script,
pinned to CP `6c296fbe561b755bda0fa87f7e1a05ab451bc2f7` and Zod 4.6.5. These are synthetic adapter
checks, not additional canonical-row or native-runtime evidence.

## Reproduction

Use only a newly created, owned disposable loopback PostgreSQL database. Set `DATABASE_URL` and
`DATABASE_MIGRATION_URL` explicitly to that fixture, with the complete test-role URL required by
the configuration parser. Build the repository dependencies before direct test invocation:

```sh
bun install --frozen-lockfile
bun run --cwd packages/types build
bun run --cwd packages/remote-content build
bun run --cwd packages/auth build
bun --conditions=react-server run packages/db/src/verify-migrations.ts
bun --conditions=react-server test \
  ./packages/db/tests/integration/group-channels.test.ts \
  ./packages/db/tests/integration/group-grant-issuer.test.ts \
  ./packages/db/tests/integration/group-standing-product-boundary.test.ts \
  ./packages/db/tests/integration/group-standing-read-model.test.ts \
  ./packages/db/tests/integration/group-agent-candidates.test.ts \
  ./packages/db/tests/integration/group-turn-coordinator.test.ts \
  ./packages/db/tests/integration/group-lead-cancellation.test.ts \
  ./packages/db/tests/integration/group-turn-product.test.ts
bun --conditions=react-server test \
  ./packages/db/tests/integration/lead-source-product.test.ts \
  ./packages/db/tests/integration/lead-source-lock-order.test.ts
bun scripts/setup-source-contract-tests.mjs
bun --conditions=react-server test \
  ./apps/web/test/lead-source-contract.test.ts \
  ./apps/web/test/lead-product-reader.test.ts
```

The initial migration invocation omitted a URL password and was rejected by the configuration
parser before migration. The successful invocation used a synthetic fixture-only password.
The original sandbox denied PostgreSQL shared-memory initialization and Bun cache writes;
the same task-owned setup succeeded through the normal execution approval mechanism.

## Remaining acceptance

- The ordinary `lead-product-reader.ts` HTTP reader deliberately rejects
  `agentWorkspaceId !== workspaceId`. A foreign enlistment is participation authority, not
  source execution/model/tool/payer authority. Preserve that guard.
- `lead-source-contract.ts` projects a candidate conversation+Agent context identity and checks
  retained publication pins. It is explicitly unwired to HTTP. A schema projection and same-name
  identity tests do not prove physical per-conversation session/memory/tool isolation.
- Complete source-authorized destination selection, combined production fences, delivery
  integration and disposable physical tool-effect proof remain outstanding, as recorded in
  [Pi lead composition](../architecture/pi-lead-product-composition.md). This run does not satisfy
  those gates or the broader parent/native acceptance.
- No new source defect was established by this qualification. Reuse the merged group mechanisms
  when advancing the remaining execution lane; do not recreate them or widen existing grants.

## Log integrity

SHA-256 of the original run logs (timings and notices are run-specific):

- Group integration: `3187d2082e0d8501d019044b5c6c894506345eb428f407a1ba654b97e9576d6b`.
- Canonical migrations: `f250079dd875dd60c2961b7c418cd29794898ac854c6f700e0f82769d18a10af`.

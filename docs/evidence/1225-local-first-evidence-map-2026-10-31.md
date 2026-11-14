# #1225 local-first evidence map — 2026-10-31

Re-points the 24 requirement ids and A01–A40 named by
[#1225](https://github.com/adea-ai/adea/issues/1225) (parent
[#1183](https://github.com/adea-ai/adea/issues/1183)) at current `main` after the move to
local-first execution. It replaces the 2026-10-26 map
([1225-requirement-evidence-map-2026-10-26.md](1225-requirement-evidence-map-2026-10-26.md)),
whose receipts were pinned to `e8b75daa…` and pointed at hosted lead paths that no longer exist.

This is a readiness map. It certifies nothing and closes no issue: #1225 and #1183 stay open.

- **Pin:** `adea` at `173b007b931d4fcdb6588a86361a39ac8733f6e1`
  (`feat(pi): say when this machine can't run the lead's profile`), the head of the Pi stack
  queued on `main` `f9aacd77` (#1874): the device Octy lead pin and residency tests (octy-pin) and
  the lead-profile state. It was first pinned at `ec8b8dcc…` (#1819); see
  [Refresh, later on 2026-10-31](#refresh-later-on-2026-10-31).
- **Manifest:** [docs/plans/m18-evidence-manifest.json](../plans/m18-evidence-manifest.json).
- **Validator:** [scripts/evidence-manifest.mjs](../../scripts/evidence-manifest.mjs) (merged by
  [#1236](https://github.com/adea-ai/adea/pull/1236)), extended here to validate and count
  dispositions.
- **Requirement and A-id wording:** the #1225 PRD and TDD (Google Docs). They were read to choose
  the evidence; this repository still carries ids, gaps and notes only.

## What changed since the last map

| Then (pin `e8b75daa…`)                                      | Now (pin `ec8b8dcc…`)                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The lead ran on the hosted Control Plane, prepared by Adea. | The Pi durable agent runs in the desktop app's local control plane (`pi-host`), pinned by release and digest.                                                                                                                                                          |
| Provider keys reached a hosted model-connections proxy.     | Keys stay in the OS keychain on the device and model calls go directly to the provider. Only OpenAI keys go to the local pi-host so far.                                                                                                                               |
| Budget reservation was a hosted admission claim.            | pi-host enforces a $25 cap with a $10 alert per workspace on the device (control-plane [#1469](https://github.com/adea-ai/control-plane/pull/1469)).                                                                                                                   |
| Hosted execution, LangGraph and Restate were in the stack.  | Removed: adea [#1818](https://github.com/adea-ai/adea/pull/1818); control-plane [#1478](https://github.com/adea-ai/control-plane/pull/1478), [#1489](https://github.com/adea-ai/control-plane/pull/1489), [#1504](https://github.com/adea-ai/control-plane/pull/1504). |
| Browsers and phones called hosted routes.                   | An end-to-end encrypted device relay carries sealed envelopes; the primary device approves each session.                                                                                                                                                               |
| Chat view.                                                  | Agent view.                                                                                                                                                                                                                                                            |

## Re-pin on GitLab main, 2026-11-09

Re-pinned to `2aa27379d0d3d93219f68f8226e923b3e19a24a0`, GitLab `main` after the move to GitLab
(issue [adea-ai/ade/adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11), formerly
#1225). All 57 receipts were regenerated there and all passed; no test reference changed.

The GitLab history rewrite gave the repository a new root commit, `707e40a7…` (it was
`663f2bd9…`, with the same subject). The manifest's identity root and the two validator tests that
named pre-rewrite commits now use the rewritten ones (`707e40a7…`, and `3e3ad172…` for the old
release commit `34e173df…`). Before this change the validator refused a GitLab checkout with
"root 663f2bd9… absent", and `scripts/evidence-manifest.test.ts` failed one test on that checkout.

`node scripts/evidence-manifest.mjs --local-only` at the new pin:

```text
{"pending":63,"invalid":0,"repo-verified":1,"candidate-compatible":0}
dispositions: {"repo-evidence":32,"needs-live-run":13,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

Counts match the 2026-10-31 refresh, so the code that landed since then left this evidence intact.
What closes the remaining ids is unchanged: the in-app live run (`lead-turn`, `child-session`,
`child-cancel`, `cap-and-alert`, `relay-approval`) for the 13 `needs-live-run` ids, and a packaged
candidate for the 16 `needs-packaged-candidate` ids.

## DB-backed receipts, 2026-11-09

The 16 DB-backed integration files the manifest cited as source text now have receipts, run at
the same pin (`2aa27379…`) on a disposable PostgreSQL 16.15 instance initialised with
`infra/postgres/init/001-roles.sql` and migrated with `bun run --cwd packages/db db:verify` (77
migrations). `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `AUTH_DATABASE_URL` used the application
role, `DATABASE_MIGRATION_URL` the migration role and `MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL` the
administrator. Each envelope records its exact command; all 16 passed (154 tests).

Eight ids whose only remaining gap was that missing receipt, or a gap that no longer applies with a
single device engine, are now `complete` with human-authored criteria: `A01`, `A02`, `A06`, `A07`,
`A10`, `A31`, `REQ-154` and `REQ-176`. The DB-receipt gap was dropped from the other entries that
cited those files; their remaining gaps are unchanged.

```text
{"pending":55,"invalid":0,"repo-verified":9,"candidate-compatible":0}
dispositions: {"repo-evidence":32,"needs-live-run":13,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

## Refresh, later on 2026-10-31

Re-pinned from `ec8b8dcc…` to `173b007b…` and every receipt regenerated there (57 files, all
passed). What today's work adds:

| Work                                                                                         | Ids                             | Evidence at the pin (file: title)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Still needs                                                                     |
| -------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Lead-turn events and child tool calls in the lead stream (control-plane #1524, #1546; #1853) | A39, A15                        | `packages/api-client/tests/unit/relay-lead-events.test.ts`: "a sealed events page opens here and decodes into runtime events, in seq order", "a malformed page is refused whole, never kept in part", "a request outside the contract never leaves the session, nor does one without a key"; `packages/workspace-ui/tests/unit/lead-turn-events.test.ts`: "events arrive ordered and de-duplicated by seq, and reading stops on complete", "a failed read backs off, keeps the events already received, and resumes from the last seq"                                                                                                                                                                                              | live run `lead-turn`; pi-host producing the tool-call events is not re-verified |
| ask_user questions and the sealed answer route (control-plane #1551, #1558; #1853 client)    | A15                             | `packages/api-client/tests/unit/relay-lead-question.test.ts`: "answers are sealed under the newest key, bound to the turn message and the question", "answers that do not fit the question are refused before anything is sealed or sent", "without a content key nothing is sent"                                                                                                                                                                                                                                                                                                                                                                                                                                                  | live run `lead-turn`, `child-session`                                           |
| The desktop `/ready` gate (#1853)                                                            | REQ-012                         | `apps/desktop/tests/pi-device.test.ts`: "is available only once GET /ready answers 200, and again only after it does", "refuses every frame with 503 while the host is not ready, and re-checks after a failure"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                               |
| The device Octy lead pin and the child default (octy-pin, control-plane #1563)               | REQ-120, A11, A01, A39          | `packages/types/tests/device-lead-profile.test.ts`: "the built-in device lead pin is the exact Pi host Octy profile", "only the exact id and version pair is the built-in pin"; `packages/workspace-ui/tests/unit/workspace-lead-load.test.ts`: "an admin with no lead provisions once on the device profile and lands on ready setup"; `packages/workspace-ui/tests/unit/lead-model-state.test.ts`: "the lead model also becomes the child default until a child is chosen"                                                                                                                                                                                                                                                        | live run `lead-turn` for REQ-120                                                |
| `lead_profile_not_on_device`                                                                 | A11, A34, REQ-119, REQ-133, A39 | `packages/api-client/tests/unit/relay-lead-turn.test.ts`: "a lead pinned to a profile the machine cannot run is refused before any machine call", "the Pi host's profile refusals are recorded, then read as the lead-profile state"; `packages/workspace-ui/tests/unit/workspace-lead-setup.test.ts`: "a lead pinned to a profile the machine can't run says so, even with a ready model"; `packages/workspace-ui/tests/unit/lead-turn-state.test.ts`: "a lead profile the machine can't run reads as that state on prepare and start, and nothing more is asked". E2E `apps/web/e2e/workspace-lead-setup.spec.ts` "a lead pinned to a profile the machine can't run says so and never writes" passed locally and is not a receipt | —                                                                               |
| Relay approvals in the app                                                                   | A36, A23                        | Not at this pin: queued separately on the encryption stack (#1859) as `relay-approvals__project-thread-x2h213__bb5c5b1b` with `apps/desktop/tests/pi-device-relay-approval-queue.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | live run `relay-approval`                                                       |
| Residency (M18.02.2, [m18-02-2-export-residency.md](m18-02-2-export-residency.md))           | A27, A36, A38                   | `packages/db/tests/unit/server-credential-residency.test.ts`: "no app-schema column can hold a provider key or other raw reusable secret", "the session and invitation credentials the server does hold are stored only as digests"; `packages/db/tests/unit/portable-export-content.test.ts`: "a sealed body travels as its ciphertext and binding, unchanged, with its links kept". DB-backed `packages/db/tests/integration/portable-export-sealed-residency.test.ts` is cited as source text only                                                                                                                                                                                                                               | a disposable-database receipt for the sealed-residency suite                    |

Removed since the first pin, so no longer cited:

- `apps/web/test/lead-management-tools.test.ts` went with the hosted lead-management paths
  ([#1838](https://github.com/adea-ai/adea/pull/1838)). `A33` lost its only evidence and moves from
  `repo-evidence` to `needs-live-run` (`lead-turn`): management tools now run in the device
  pi-host. This is a judgement for the owner to confirm.
- `packages/types/tests/runtime-node-delivery.test.ts` went with the Postgres task-submission relay
  ([#1839](https://github.com/adea-ai/adea/pull/1839)). `A23` keeps its other four titles and no
  longer claims signed node pulls.
- "structural lead remains setup-blocked without catalog or model calls" went with the placeholder
  lead (octy-pin). Its four ids now cite "the built-in device lead pin is available at any revision
  without a catalog call" and record the change as a gap.
- Two `pi-device-local-credentials` titles were reworded (#1853); `REQ-059` cites the new wording.

`packages/workspace-ui/tests/unit/lead-turn-events.test.ts` needs the package's Solid preload, so
its receipt runs from `packages/workspace-ui` like the `packages/data` receipts.

The pin is a commit that exists only in the integration queue until it lands on `main`. If it is
landed with a different sha, the receipts must be regenerated at the landed commit; until it is on
GitHub, the validator needs `--local-only` and the authorized-read test in
`scripts/evidence-manifest.test.ts` ("a different immutable root is refused by the identity check")
cannot fetch it.

## Validator counts, before and after

Before: the validator as merged, on the manifest as merged (`node scripts/evidence-manifest.mjs`
at `ec8b8dcc`, pin `e8b75daa`):

```text
{"pending":64,"invalid":0,"repo-verified":0,"candidate-compatible":0}
certification: incomplete (0 of 64 candidate-compatible)
```

After the first map (pin `ec8b8dcc`):

```text
{"pending":63,"invalid":0,"repo-verified":1,"candidate-compatible":0}
dispositions: {"repo-evidence":33,"needs-live-run":12,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

After the refresh (pin `173b007b`, `node scripts/evidence-manifest.mjs --local-only`):

```text
{"pending":63,"invalid":0,"repo-verified":1,"candidate-compatible":0}
dispositions: {"repo-evidence":32,"needs-live-run":13,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

`REQ-012` is the one `repo-verified` id: its single criterion (Pi Durable is the only lead offered)
is proved by three passing titles in `apps/desktop/tests/pi-device.test.ts`. Every other id stays
`partial` with its gaps listed, because its criterion is not fully proved by a passing test.

Volume: 212 test references (173 distinct titles in 73 files), 128 execution references to 57
receipts, all regenerated at the pin. 35 references in 16 DB-backed files are source text only.

## Dispositions

Every id names exactly one disposition: where the evidence that would close it comes from. A
disposition never changes the validator status.

- `repo-evidence`: exact current repository evidence: a test file, the test title, and the command
  in its receipt.
- `needs-live-run`: the in-app live run on the first new dev build. Its steps are `lead-turn`,
  `child-session`, `child-cancel`, `cap-and-alert` and `relay-approval`.
- `needs-packaged-candidate`: a packaged or deployed candidate run.
- `superseded`: no longer applies; links name the PRs that replaced it.

## Matrix — 64 ids

"Run" titles passed in a receipt generated at the pin. "Source-only" titles are declared in a
DB-backed integration suite that was not run for this map (no disposable database was available).

| Id        | Disposition                | Closes with                                                                                                                                                                                                                                                                             | Validator status | Titles (receipted / source-only) | Test files |
| --------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | -------------------------------- | ---------- |
| `REQ-005` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 2 source-only            | 4          |
| `REQ-012` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | repo-verified    | 5 run / 0 source-only            | 1          |
| `REQ-033` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 1          |
| `REQ-059` | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 6 run / 0 source-only            | 3          |
| `REQ-108` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 6 run / 0 source-only            | 4          |
| `REQ-118` | `needs-live-run`           | live run: `lead-turn`, `cap-and-alert`                                                                                                                                                                                                                                                  | pending          | 6 run / 0 source-only            | 4          |
| `REQ-119` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 7 run / 1 source-only            | 6          |
| `REQ-120` | `needs-live-run`           | live run: `lead-turn`, `child-session`                                                                                                                                                                                                                                                  | pending          | 3 run / 0 source-only            | 2          |
| `REQ-130` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 4 run / 0 source-only            | 4          |
| `REQ-131` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 4 run / 0 source-only            | 3          |
| `REQ-132` | `needs-live-run`           | live run: `child-cancel`                                                                                                                                                                                                                                                                | pending          | 6 run / 0 source-only            | 4          |
| `REQ-133` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 5 run / 0 source-only            | 4          |
| `REQ-134` | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 4 run / 0 source-only            | 4          |
| `REQ-135` | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | none                             | 0          |
| `REQ-136` | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | none                             | 0          |
| `REQ-150` | `needs-live-run`           | live run: `cap-and-alert`                                                                                                                                                                                                                                                               | pending          | 1 run / 0 source-only            | 1          |
| `REQ-151` | `needs-live-run`           | live run: `cap-and-alert`                                                                                                                                                                                                                                                               | pending          | 1 run / 0 source-only            | 1          |
| `REQ-153` | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | none                             | 0          |
| `REQ-154` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 0 run / 3 source-only            | 1          |
| `REQ-155` | `superseded`               | by [adea#1818](https://github.com/adea-ai/adea/pull/1818), [control-plane#1504](https://github.com/adea-ai/control-plane/pull/1504), [control-plane#1489](https://github.com/adea-ai/control-plane/pull/1489)                                                                           | pending          | none                             | 0          |
| `REQ-174` | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 1 source-only            | 2          |
| `REQ-175` | `superseded`               | by [adea#1818](https://github.com/adea-ai/adea/pull/1818), [control-plane#1478](https://github.com/adea-ai/control-plane/pull/1478), [control-plane#1489](https://github.com/adea-ai/control-plane/pull/1489), [control-plane#1507](https://github.com/adea-ai/control-plane/pull/1507) | pending          | none                             | 0          |
| `REQ-176` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 0 run / 2 source-only            | 1          |
| `REQ-177` | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | none                             | 0          |
| `A01`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 2 source-only            | 4          |
| `A02`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 2 run / 2 source-only            | 4          |
| `A03`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 0 source-only            | 1          |
| `A04`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 2          |
| `A05`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 4 run / 0 source-only            | 4          |
| `A06`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 1 source-only            | 2          |
| `A07`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 1 source-only            | 4          |
| `A08`     | `needs-live-run`           | live run: `lead-turn`, `child-session`                                                                                                                                                                                                                                                  | pending          | 1 run / 0 source-only            | 1          |
| `A09`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 2 source-only            | 3          |
| `A10`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 2 source-only            | 3          |
| `A11`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 7 run / 0 source-only            | 4          |
| `A12`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 2 run / 0 source-only            | 2          |
| `A13`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 2 run / 0 source-only            | 1          |
| `A14`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 2          |
| `A15`     | `needs-live-run`           | live run: `lead-turn`, `child-session`                                                                                                                                                                                                                                                  | pending          | 6 run / 0 source-only            | 4          |
| `A16`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 1 source-only            | 2          |
| `A17`     | `needs-live-run`           | live run: `child-session`, `child-cancel`                                                                                                                                                                                                                                               | pending          | 2 run / 1 source-only            | 3          |
| `A18`     | `needs-live-run`           | live run: `lead-turn`, `child-cancel`                                                                                                                                                                                                                                                   | pending          | 3 run / 0 source-only            | 2          |
| `A19`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 2 run / 0 source-only            | 1          |
| `A20`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 1 source-only            | 2          |
| `A21`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 1          |
| `A22`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 0 source-only            | 1          |
| `A23`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 4 run / 0 source-only            | 4          |
| `A24`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 2 run / 0 source-only            | 2          |
| `A25`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 0 source-only            | 1          |
| `A26`     | `needs-live-run`           | live run: `cap-and-alert`, `child-session`                                                                                                                                                                                                                                              | pending          | 1 run / 0 source-only            | 1          |
| `A27`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 3 source-only            | 5          |
| `A28`     | `superseded`               | by [control-plane#1478](https://github.com/adea-ai/control-plane/pull/1478), [control-plane#1489](https://github.com/adea-ai/control-plane/pull/1489)                                                                                                                                   | pending          | none                             | 0          |
| `A29`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 2          |
| `A30`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 1 run / 2 source-only            | 3          |
| `A31`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 0 run / 3 source-only            | 2          |
| `A32`     | `needs-packaged-candidate` | —                                                                                                                                                                                                                                                                                       | pending          | 0 run / 2 source-only            | 2          |
| `A33`     | `needs-live-run`           | live run: `lead-turn`                                                                                                                                                                                                                                                                   | pending          | none                             | 0          |
| `A34`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 7 run / 1 source-only            | 6          |
| `A35`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 2          |
| `A36`     | `needs-live-run`           | live run: `relay-approval`                                                                                                                                                                                                                                                              | pending          | 3 run / 2 source-only            | 5          |
| `A37`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 3 run / 0 source-only            | 2          |
| `A38`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 6 run / 0 source-only            | 5          |
| `A39`     | `needs-live-run`           | live run: `lead-turn`                                                                                                                                                                                                                                                                   | pending          | 13 run / 0 source-only           | 8          |
| `A40`     | `repo-evidence`            | —                                                                                                                                                                                                                                                                                       | pending          | 5 run / 0 source-only            | 4          |

Gaps, notes and exact titles for each id are in the
[manifest](../plans/m18-evidence-manifest.json).

## Live run on the first new dev build

| Step             | Ids it closes or completes                |
| ---------------- | ----------------------------------------- |
| `lead-turn`      | REQ-118, REQ-120, A08, A15, A18, A33, A39 |
| `child-session`  | REQ-120, A08, A15, A17, A26               |
| `child-cancel`   | REQ-132, A17, A18                         |
| `cap-and-alert`  | REQ-118, REQ-150, REQ-151, A26            |
| `relay-approval` | A36                                       |

The cap and alert are configured by this repository
(`PI_HOST_SPEND_CAP_USD = '25'`, `PI_HOST_SPEND_ALERT_USD = '10'` in
`apps/desktop/shell/src/pi-device/host.ts`, asserted by the pi-device test "configures the host
on loopback with public settings only, and pipes the secrets"). Enforcement is in pi-host
(control-plane #1469) and is not re-verified here, so only the live run proves it.

## Needs a packaged candidate (16)

REQ-059, REQ-134, REQ-135, REQ-136, REQ-153, REQ-174, A03, A12, A16, A19, A20, A22, A24, A25, A29,
A32. These need a packaged build (true OS keychain, a11y in rendered Agent view, crash and restart
faults in the device pi-host, a pi-host upgrade, multi-client reconnect) or a deployed candidate
(migration report over real data, workflows after the removals).

## Superseded (3)

| Id        | Replaced by                                                                                                                                                                                                                                                  | Why                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `REQ-155` | adea [#1818](https://github.com/adea-ai/adea/pull/1818); control-plane [#1504](https://github.com/adea-ai/control-plane/pull/1504), [#1489](https://github.com/adea-ai/control-plane/pull/1489)                                                              | No hosted active-object runtime runs leads any more. Relay Durable Object consumption is not measured. |
| `REQ-175` | adea [#1818](https://github.com/adea-ai/adea/pull/1818); control-plane [#1478](https://github.com/adea-ai/control-plane/pull/1478), [#1489](https://github.com/adea-ai/control-plane/pull/1489), [#1507](https://github.com/adea-ai/control-plane/pull/1507) | There is no previous lead path to route new admissions back to.                                        |
| `A28`     | control-plane [#1478](https://github.com/adea-ai/control-plane/pull/1478), [#1489](https://github.com/adea-ai/control-plane/pull/1489)                                                                                                                       | The graph path was retired outright, not replaced by a typed JSON workflow.                            |

These were judgements from the merged removals. **Disposition, 2026-11-11:** the 2026-11-09
rewrite of [adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11), made at Andrew's
direction, carries all three as superseded, and hosted (deployed) candidates are post-MVP. They are
disposed: no evidence will be gathered for them, they are not a release gate, and they stay out of
the remaining work counted against #11. The validator still reports them `pending` by design (a
superseded id can never claim `complete`); that count is not open work. Reopening one needs a new
owner decision.

## Repo-gap triage, 2026-11-11

The 23 `partial` ids whose disposition is `repo-evidence`, checked against GitLab `main`
`937c3d8f` (the manifest pin stays `2aa27379`). "Covered at main" names a test that now closes the
gap; it becomes manifest evidence only with a receipt at the next re-pin. Otherwise the remaining
gap is stated as concretely as the repository allows.

| Id        | Result                                                                    | Evidence at main, or the remaining gap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REQ-005` | fixed at main                                                             | `packages/data/tests/unit/zero-model-call-journey.test.ts` "browse, reconnect and opening a transcript make zero model, catalog or lead-execution calls" (one recorded fetch through the real API client, query options and event subscription; any unlisted route fails it).                                                                                                                                                                                                                                          |
| `REQ-033` | fixed at main; #811 disposed                                              | `packages/dev-view/tests/ai-elements-composition.test.ts`: "the composition list names exactly the patterns of the coverage matrix" and one "<Pattern> is composed from the shared <Components> in <consumer>" test per matrix row plus the lead transcript. Migration #811 is disposed as historical groundwork superseded by the shared foundation (UI GH-416, Adea GH-1385), per adea#33.                                                                                                                           |
| `REQ-108` | fixed at main; registry in control-plane                                  | `packages/workspace-ui/tests/unit/lead-model-state.test.ts` "a native-only subscription login is never offered to the Pi lead, while an API key connection is"; `packages/api-client/tests/unit/relay-model-connections.test.ts` "a native-only subscription login keeps the machine’s unsupported-auth reading for the Pi lead". The distinction itself is made in control-plane (`model-gateway` `selection-service.ts`, tested by `byo-eligibility-rules.test.ts`).                                                 |
| `REQ-119` | live run                                                                  | Only the quota and budget remedy is left, and it is the `cap-and-alert` live step (A26). The other gap is a history note.                                                                                                                                                                                                                                                                                                                                                                                              |
| `REQ-130` | fixed at main                                                             | `packages/workspace-ui/tests/unit/workspace-list-masking.test.tsx`: "an Agent in a Project the reader cannot see names it Unavailable Project, never its id", "a task assigned to an Agent or Project the reader cannot see masks both, never showing their ids", "an empty workspace Agents list offers New Agent and opens the create form from it", "an empty workspace task board keeps New task and opens creation from it". Other lists were already covered (group audience, directory) or are server-filtered. |
| `REQ-131` | partly covered at main                                                    | Offline and returned drafts are kept: `packages/dev-view/tests/chat-handoff-model.test.ts` "offline disables controls without silent fallback and preserves the draft" and "return-to-user preserves the unsent draft". Still open: queued (locally unsent) state, and reconnect never auto-sending a draft.                                                                                                                                                                                                           |
| `REQ-133` | live run                                                                  | A real provider failure on the device keeping draft, transcript and receipts needs the device and a provider; it belongs with the `lead-turn` live step.                                                                                                                                                                                                                                                                                                                                                               |
| `REQ-177` | fixed (docs)                                                              | [m18-restoration-limits.md](m18-restoration-limits.md) records what each removal dropped and what can be restored.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `A04`     | fixed at main                                                             | `apps/web/test/account-directory-pages.test.ts` "account inbox unread counts stay with their own workspace across workspace switches".                                                                                                                                                                                                                                                                                                                                                                                 |
| `A05`     | partly covered at main                                                    | Rendered: `apps/web/e2e/group-audience.spec.ts` "same-named Agents and people are told apart by identity in the accessible names"; DB: `packages/db/tests/integration/group-agent-candidates.test.ts` "a same-name Agent in the tenant workspace never makes the foreign one visible". Still open: dispatch reaching the right same-name Agent end to end.                                                                                                                                                             |
| `A09`     | fixed at main                                                             | `packages/db/tests/unit/artifact-reference-policy.test.ts` "sending an exactly granted current version into a group is held and denied, never delivered" (group send is refused fail-closed by design).                                                                                                                                                                                                                                                                                                                |
| `A11`     | fixed at main (unit); DB test unrun                                       | `packages/api-client/tests/unit/relay-lead-turn.test.ts` "an Agent re-pinned during an active attempt is never re-handed to the machine: start is refused and a dispatched run keeps its pin". DB-backed: `packages/db/tests/integration/lead-turn-product.test.ts` "re-pinning the lead during an active attempt keeps the admitted pin and refuses it as stale, and the next turn takes the new pin" (needs a receipt on a disposable database).                                                                     |
| `A13`     | needs control-plane                                                       | No controller audit exists for attach, review, hand-off or return. Attach and review are presentation states; hand-off and return wait on control-plane#935 (target session, task and generation through `pi-durable.lead.prepare`/`dispatch`). Control Plane must keep one append-only audit row per transition with actor, controller, target session and generation before Adea can assert it.                                                                                                                      |
| `A14`     | fixed at main                                                             | `apps/desktop/tests/dev-runtime-files-provider.test.ts` "two concurrent writers on one worktree file: exactly one lands, the other is refused until it re-reads". Worktree leases are shared ownership records that gate cleanup only; the write fence is `dev.files.write` `expectedIdentity`, and git mutations are serialised by the mutation lock (`worktree-mutation-owner.test.ts`).                                                                                                                             |
| `A21`     | gap (product)                                                             | Real missing behaviour: no adapter declares `usage` or a confirmed cancel, cancel is recorded as soon as the host asks, and the Resume control and `dev.session.resumeHarness` do not check the `resume` capability (every family declares it today). Closing it needs per-family `usage` and `cancel_confirmed` declarations, gating of resume and cancel on them, and unavailable rows in the status model.                                                                                                          |
| `A23`     | covered at main + live run                                                | Rendered waiting state: `apps/web/e2e/group-addressing.spec.ts` "the addresser runs their admitted group turn from its own intent, and an offline machine keeps it queued there" (asserts "is offline. This turn is queued for it"). In-app session approval is the `relay-approval` live step.                                                                                                                                                                                                                        |
| `A27`     | covered at main                                                           | `packages/db/tests/unit/retention-policy.test.ts` "an offline native executor keeps native transcript deletion pending and never verified" and "one completed executor cannot mask an offline executor for the same store coverage".                                                                                                                                                                                                                                                                                   |
| `A30`     | partly covered at main                                                    | Lost read state is reported: `packages/db/tests/integration/migration-snapshot-domains.test.ts` "the pinned contract still reports active-attempt ownership conflicts and lost read state". Link preservation is still not compared.                                                                                                                                                                                                                                                                                   |
| `A34`     | fixed at main (fixture); real sign-in packaged                            | `packages/workspace-ui/tests/unit/workspace-lead-setup.test.ts` "with the lead setup-blocked, a signed-in native child is startable and a signed-out one shows its sign-in remedy". A real signed-in native subscription is A22 (packaged).                                                                                                                                                                                                                                                                            |
| `A35`     | partly covered at main                                                    | The Home lead cannot be deleted: `apps/web/e2e/home-readiness-real.spec.ts` "Home bootstraps, provisions its lead once, and the server refuses to delete it". Permanent deletion of a non-Home lead failing closed is not tested.                                                                                                                                                                                                                                                                                      |
| `A37`     | fixed at main in part; native config needs live; pi-host in control-plane | `apps/desktop/tests/acp-stdio-tool-consent.test.ts` "a changed harness configuration gains no effect: new MCP, shell and network tools are refused before they run". Hooks and MCP servers a native harness loads from its own settings never pass through the host (the Claude driver does not pin `--setting-sources` or `--strict-mcp-config`), so that part needs a live device and a product decision. pi-host tool policy needs its own control-plane test.                                                      |
| `A38`     | partly covered at main                                                    | Logs and export: `apps/web/test/integration/vps-provider-key-canary.test.ts` "no provider key and no machine secret is in Postgres, the Durable Object, a response or a log"; `apps/web/test/integration/portable-export-authenticated-path.test.ts` "none carries source secrets or any credential material, and every route answer was logged". Recovery and model-context preparation are in pi-host (control-plane).                                                                                               |
| `A40`     | live run                                                                  | Only quota exhaustion after selection is left, and it is the `cap-and-alert` live step (A26).                                                                                                                                                                                                                                                                                                                                                                                                                          |

Summary: 1 covered at main (A27), 6 partly covered (REQ-131, A05, A23, A30, A35, A38), 3 left
only to the live run (REQ-119, REQ-133, A40), and 13 with a named repository gap.

**Gap fixes, later on 2026-11-11 (branch `fix/m18-repo-gaps`):** of the 13, 10 now have
covering tests or a record (REQ-005, REQ-033, REQ-108, REQ-130, REQ-177, A04, A09, A11, A14,
A34), A37 is covered in its host-side part, A13 needs a Control Plane audit record, and A21 is a
real product gap. The new tests become manifest evidence only with receipts at the next re-pin;
A11's DB-backed test also needs a disposable database.

## Findings

- Only OpenAI keys go to the local pi-host. Other providers still take the cloud connection path
  (`apps/desktop/tests/pi-device-local-credentials.test.ts`, "other providers, other workspaces and
  a stopped host all go to the cloud"). Recorded as a gap on REQ-059 and A39.
- The cap is configured here and enforced in control-plane. No repository test here proves
  enforcement.
- `REQ-177` has no repository record of restoration limits for the hosted-path, LangGraph and
  Restate removals.
- Fence and rollback suites (`lead-turn-rollback`, `lead-turn-historical`) still exist at the pin,
  so A31, REQ-154 and REQ-176 keep repository evidence. They are DB-backed and need a disposable
  database receipt.
- Two titles cited by the old map no longer exist (`lead-product-reader` and `model-connections`
  were rewritten for the relay). Their ids now cite the current titles.

## DB-backed suites cited as source text

These 16 files hold 35 cited titles. Each receipt needs a disposable database (see
[docs/plans/m18-evidence-manifest.md](../plans/m18-evidence-manifest.md)), then
`bun test --conditions=react-server --timeout 120000 <file> --reporter=junit --reporter-outfile=junit.xml`:
`apps/web/test/integration/{artifact-reference-routes,group-channel-routes,group-turn-authority-journey,portable-export-authenticated-path,protected-home-lifecycle}.test.ts`
and
`packages/db/tests/integration/{artifact-reference-service,blank-workspace-isolation,conversations,lead-child-publications,lead-setup-blocked-independence,lead-turn-historical,lead-turn-rollback,lead-turns-recent,migration-snapshot-capture,portable-export-sealed-residency,workspace-leads}.test.ts`.

## Reproduction

```sh
bun install --frozen-lockfile
# workspace packages resolve their built exports in tests
for p in types state auth api-client data db remote-content ui workspace-nav app-core dev-view workspace-ui; do (cd packages/$p && bun run build); done
# each receipt's own command, from docs/plans/m18-evidence-runs/*.execution.json
node scripts/evidence-manifest.mjs
node scripts/evidence-manifest.mjs --json
bun test scripts/evidence-manifest.test.ts
```

Receipts for `packages/data` files and the `relay-session-panel` test were run from their package
directory with the package's own test flags; the command in each receipt says so.

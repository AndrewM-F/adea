# #1225 requirement and A01–A40 evidence map — 2026-10-26 (rev. 2026-10-27)

**Filename kept, date explained.** `2026-10-26` is the local authoring date (America/Puerto_Rico,
AST, UTC−4) of this map and its base: base commit `6a7d360c…` was authored
2026-10-26T21:13:54−04:00 and map head `2cca108f…` 2026-10-26T21:50:03−04:00. The job/worktree
label `20261027` is the **UTC** date of this revision run, which crossed midnight UTC (2026-10-27
03:56 UTC). Same wall-clock window; the base and every reading below are unchanged. The name stays
for PR continuity; no other file referenced it.

> **Superseded on 2026-10-31** by
> [1225-local-first-evidence-map-2026-10-31.md](1225-local-first-evidence-map-2026-10-31.md), which
> re-pins the manifest to current `main` after the move to local-first execution. This record is
> kept as history.

## Disposition

Documentation only. Maps the 24 requirement ids and the 40 acceptance ids (A01–A40) named by
[#1225](https://github.com/adea-ai/adea/issues/1225) to evidence that exists here at the stated
base, marking every unsupported, stale or unknown part explicitly. Changes no product code, test or
snapshot; certifies nothing; closes no issue. [#1225](https://github.com/adea-ai/adea/issues/1225)
and parent [#1183](https://github.com/adea-ai/adea/issues/1183) stay open. No production or live
user data, credentials, or deployed or packaged artifacts were read.

- **Evidence base:** `6a7d360cfdf38b05fd1a8336ddca013698f1f35e` —
  `feat(auth): add optional Resend email transport (#1667)`, 2026-10-26, branch
  `codex/opencode-1225-evidence-map-20261027` (from `main` at the same commit).
- **Map head:** `2cca108f0f4a666ffdea1f25e066819b3840cb82` — parent of this revision on draft PR
  [#1670](https://github.com/adea-ai/adea/pull/1670).
- **Canonical mapping:**
  [docs/plans/m18-evidence-manifest.json](../plans/m18-evidence-manifest.json), repo `adea` pinned
  to `e8b75daa5cc996a4c0d84489a3885535c3045a2f` (`test(web): … (#1251)`, 2026-10-10), root
  `663f2bd9133cd8bd3b4576224eb1caabf96cc34b`. The base is **383 commits ahead of that pin** —
  GitHub compare of the same two commits: `status: ahead`, `ahead_by: 383`, `behind_by: 0`,
  merge base = the pin — so the pin is an ancestor and the manifest is `stale: true`. The runner
  prints `behind: 35` only because this checkout is shallow
  (`git rev-parse --is-shallow-repository` = `true`; local boundary `e00e5b41`,
  `docs(product): … (#1628)`): 35 is the local window, not the history between the two commits.
- **Validator:** [scripts/evidence-manifest.mjs](../../scripts/evidence-manifest.mjs), merged by
  [#1236](https://github.com/adea-ai/adea/pull/1236) (merge `40f54c826aa31de022b8596ec9c379bb61c132a8`,
  head `ef8d6b9f8115016d2d6b2361d2604702c48365f8`), last changed by
  [#1550](https://github.com/adea-ai/adea/pull/1550) (`6ae374de95c2ca3b76e8ca8e6c776d365ffb6924`).
  The manifest, its receipts and their prose record
  [docs/plans/m18-evidence-manifest.md](../plans/m18-evidence-manifest.md) are unchanged since
  `40f54c82…`.
- **Runner** for the base readings:
  [scripts/evidence-candidate-certification.mjs](../../scripts/evidence-candidate-certification.mjs)
  and [docs/plans/m18-candidate-certification.md](../plans/m18-candidate-certification.md) from
  `6ae374de…` (#1550); readiness provenance
  [docs/plans/m18-readiness-inventory.json](../plans/m18-readiness-inventory.json) (`043425c5…`,
  #1586).
- **Version schemas:** `adea.evidence.execution.v1`, `adea.evidence.candidate.v1`,
  `adea.evidence.candidate-certification.v1`.

Requirement and A-id **wording** lives in the #1225 PRD and TDD (external Google Docs), not in this
repository. Nothing here quotes or paraphrases that text; ids, readiness-inventory pointers and the
manifest's own gap text are what the repository can support.

## Shared definitions

- **Status** (runner receipt status at the base): `carried` = cited test file byte-identical
  pin→base, so the pinned receipt still describes the base (not re-run here); `stale` = the cited
  test file changed pin→base, so the pinned receipt describes a tree that no longer exists;
  `pending` = no repository evidence mapped.
- **Class:** `source-only` for every `carried`/`stale` row († `source-only
  (disposable-integration)` for A09), `unavailable` for every `pending` row. No id is
  `packaged` or `deployed`.
- **Disposition** was read **without `--run`**, so `passed`/`failed` are `0` by construction,
  no journey ran (`journeys: []`) and lexical discovery did not run (`discovered: []` on every
  row). `untestable` is the runner's default for an evidence-less row whose discovery did not run —
  **not** a finding that the behavior cannot be tested. The three `unavailable` rows
  (`REQ-150`, `REQ-151`, `REQ-155`) carry a readiness criterion whose method kind is
  `unavailable` or `not-claimed`.
- **Evidence** cites T-codes. Every envelope is `{schema: "adea.evidence.execution.v1", repository:
  "adea", sourceSha: "e8b75daa5cc996a4c0d84489a3885535c3045a2f", executedAtHead:
  "e8b75daa5cc996a4c0d84489a3885535c3045a2f", exitCode: 0, status: "passed"}`, committed by
  [#1236](https://github.com/adea-ai/adea/pull/1236) and unchanged since; each receipt records its
  own JUnit counts, sha256 and citing ids. **None of the 27 exists at the pin, and none was produced
  at the base.** Receipts live in `docs/plans/m18-evidence-runs/` (committed by
  [#1236](https://github.com/adea-ai/adea/pull/1236)); each receipt's name is its test path with
  `/` replaced by `__` plus `.execution.json` — for example
  [T01's receipt](../../docs/plans/m18-evidence-runs/apps__desktop__tests__dev-runtime-deny-policy.test.execution.json):
  `T01` apps__desktop__tests__dev-runtime-deny-policy · `T02` apps__desktop__tests__workspace-local-data · `T03` apps__web__test__account-directory-pages · `T04` apps__web__test__agent-profile-availability · `T05` apps__web__test__agent-profile-pin · `T06` apps__web__test__desktop-workspace-deletion · `T07` apps__web__test__integration__artifact-reference-routes · `T08` apps__web__test__lead-product-reader · `T09` apps__web__test__lead-turn-runtime · `T10` apps__web__test__lead-turn-sdk-adapter · `T11` apps__web__test__workspace-deletion · `T12` packages__api-client__tests__unit__lead-turns · `T13` packages__api-client__tests__unit__model-connections · `T14` packages__api-client__tests__unit__runtime-node-delivery · `T15` packages__data__tests__unit__account-directory-keys · `T16` packages__data__tests__unit__events-audience · `T17` packages__data__tests__unit__mutations-audience · `T18` packages__db__tests__integration__artifact-reference-service · `T19` packages__db__tests__unit__artifact-reference-policy · `T20` packages__db__tests__unit__group-participation-policy · `T21` packages__db__tests__unit__migration-snapshot-comparator · `T22` packages__types__tests__runtime-node-delivery · `T23` packages__workspace-ui__tests__unit__composer-submission-identity · `T24` packages__workspace-ui__tests__unit__lead-conversation-model · `T25` packages__workspace-ui__tests__unit__lead-model-state · `T26` packages__workspace-ui__tests__unit__lead-turn-presentation · `T27` packages__workspace-ui__tests__unit__lead-turn-state
- **Provenance** cites readiness-criteria ids from
  [docs/plans/m18-readiness-inventory.json](../plans/m18-readiness-inventory.json) (`043425c5…`,
  #1586); 31 criteria map to an id, the 21 distinct ones are:<br>`COST-01` PRD REQ 005; TDD A10, A12; TDD meas. criteria (Direct-path independence)<br>`ACC-02` PRD REQ 135; TDD §20, A25<br>`ACC-07` PRD REQ 135-136; TDD §20, A25<br>`ACC-01` TDD §20, A25; PRD REQ 136; TDD meas. criteria (Accessibility)<br>`ACC-03` PRD REQ 136 (text zoom, reduced motion, contrast, keyboard traversal, screen-reader order)<br>`ACC-04` PRD REQ 136<br>`ACC-05` PRD REQ 136 (contrast); appearance presets and canonical editor roles<br>`COST-03` TDD §16, REQ 150 (transactional reservation; per-request enforcement before any hard-limit claim)<br>`COST-08` TDD §20 meas. criteria; TDD §16 REQ 150<br>`COST-04` TDD §16, REQ 151 (estimate, reserved, reported, reconciled and settled cost kept distinct)<br>`COST-06` TDD §17 (provider cost, Agent HQ credits and native subscription usage kept separate); TDD §16 REQ 151<br>`OPS-02` TDD §16, REQ 153; TDD §18 Metrics<br>`OPS-03` TDD §16, REQ 154 (stop admissions, inspect stuck jobs, revoke grants, fence attempts, reconcile)<br>`COST-05` TDD §16, REQ 155; PRD section 21 'Performance targets and capacity'<br>`COST-07` TDD meas. criteria (Simplification); TDD §17 REQ 155 business case<br>`OPS-05` TDD §18 Rollback, REQ 175 (route new admissions back; retain compatible readers)<br>`OPS-06` TDD §18, REQ 176; TDD §20, A31 (rollback with active new and old work, uncertain effects)<br>`ACC-06` M12 #541 manual certification (docs/evidence/m12-541-manual-a11y-certification-2026-10-06.md, residuals)<br>`OPS-09` TDD §20, A27, A36 (portable authorized export; residency)<br>`COST-02` TDD A34, A39, A40; PRD REQ 051, 059<br>`OPS-08` PRD REQ 045; TDD §20, A35 (permanent deletion gated on trusted cleanup)
- **Open** counts the id's unresolved manifest items; all open, none waived or re-verified here.

## Coverage counts (exact, at the base)

**64** ids = 24 `REQ-*` + 40 `A01`–`A40`. Manifest: `pending` **64**, `invalid` **0**,
`repo-verified` **0**, `candidate-compatible` **0**, candidate references **0**, declared contract
versions **0**, `coverage: complete`/`criteria[]` **0 / 0**. Runner receipt status: `carried`
**4**, `stale` **24**, `pending` **36**, `verified`/`unavailable`/`rejected` **0 / 0 / 0**.
Disposition: `skipped` **28**, `untestable` **33**, `unavailable` **3**, `passed`/`failed`
**0 / 0**. Class: `source` **27**, `disposable-integration` **1**,
`packaged-native`/`deployed`/`owner-daily-driver` **0 / 0 / 0**. **Certified 0 of 64**;
**source-verified at the base 0 of 64** (no suite re-run); **external gates open 9**. Volume: ids
with any evidence **28**, none **36**; test refs **72 / 56 titles / 27 files**; execution refs
**50 / 27 receipts**; `sourceReferences` **51 / 30 files** (context only); candidate refs **0**;
cited files changed pin→base **15 of 27**; receipts at the pin **0 of 27** (all added by #1236);
readiness criteria mapped to an id **31**. Inspection (git object reads, no execution) found
**27/27** cited test files at the base, **56/56** cited titles as quoted literals, **27/27** receipts
matching the manifest-declared sha256, **30/30** `sourceReferences` present. **Test execution:
none** for this map. These are this run's output, not a restatement of the historical counts on
[#1225](https://github.com/adea-ai/adea/issues/1225).

## Matrix — 64 ids

| Id        | Status  | Disposition   | Evidence      | Provenance        | Open |
| --------- | ------- | ------------- | ------------- | ----------------- | ---- |
| `REQ-005` | carried | `skipped`     | `T04`         | `COST-01`         | 2    |
| `REQ-012` | pending | `untestable`  | —             | —                 | 2    |
| `REQ-033` | pending | `untestable`  | —             | —                 | 2    |
| `REQ-059` | stale   | `skipped`     | `T02`         | —                 | 3    |
| `REQ-108` | stale   | `skipped`     | `T25/T27`     | —                 | 3    |
| `REQ-118` | stale   | `skipped`     | `T13/T25`     | —                 | 3    |
| `REQ-119` | stale   | `skipped`     | `T04/T27`     | —                 | 3    |
| `REQ-120` | pending | `untestable`  | —             | —                 | 1    |
| `REQ-130` | stale   | `skipped`     | `T03/T26`     | —                 | 3    |
| `REQ-131` | stale   | `skipped`     | `T12/T23`     | —                 | 3    |
| `REQ-132` | stale   | `skipped`     | `T27`         | —                 | 3    |
| `REQ-133` | pending | `untestable`  | —             | —                 | 2    |
| `REQ-134` | stale   | `skipped`     | `T09/T27`     | —                 | 3    |
| `REQ-135` | pending | `untestable`  | —             | `ACC-02/07`       | 2    |
| `REQ-136` | pending | `untestable`  | —             | `ACC-01/03/04/05` | 2    |
| `REQ-150` | pending | `unavailable` | —             | `COST-03/08`      | 1    |
| `REQ-151` | pending | `unavailable` | —             | `COST-04/06`      | 1    |
| `REQ-153` | pending | `untestable`  | —             | `OPS-02`          | 2    |
| `REQ-154` | pending | `untestable`  | —             | `OPS-03`          | 2    |
| `REQ-155` | pending | `unavailable` | —             | `COST-05/07`      | 1    |
| `REQ-174` | stale   | `skipped`     | `T21`         | —                 | 3    |
| `REQ-175` | pending | `untestable`  | —             | `OPS-05`          | 2    |
| `REQ-176` | pending | `untestable`  | —             | `OPS-06`          | 2    |
| `REQ-177` | pending | `untestable`  | —             | —                 | 1    |
| `A01`     | carried | `skipped`     | `T24`         | —                 | 2    |
| `A02`     | pending | `untestable`  | —             | —                 | 1    |
| `A03`     | pending | `untestable`  | —             | —                 | 2    |
| `A04`     | stale   | `skipped`     | `T03/T15`     | —                 | 2    |
| `A05`     | pending | `untestable`  | —             | `COST-01`         | 1    |
| `A06`     | pending | `untestable`  | —             | —                 | 1    |
| `A07`     | stale   | `skipped`     | `T16/T20`     | —                 | 2    |
| `A08`     | pending | `untestable`  | —             | —                 | 1    |
| `A09`     | stale†  | `skipped`     | `T07/T18/T19` | —                 | 1    |
| `A10`     | pending | `untestable`  | —             | `COST-01`         | 1    |
| `A11`     | carried | `skipped`     | `T05`         | `ACC-06`          | 2    |
| `A12`     | pending | `untestable`  | —             | `COST-01`         | 1    |
| `A13`     | pending | `untestable`  | —             | —                 | 1    |
| `A14`     | pending | `untestable`  | —             | —                 | 2    |
| `A15`     | pending | `untestable`  | —             | —                 | 1    |
| `A16`     | stale   | `skipped`     | `T09`         | —                 | 2    |
| `A17`     | pending | `untestable`  | —             | —                 | 1    |
| `A18`     | stale   | `skipped`     | `T09/T27`     | —                 | 1    |
| `A19`     | pending | `untestable`  | —             | —                 | 1    |
| `A20`     | stale   | `skipped`     | `T09/T10`     | —                 | 2    |
| `A21`     | pending | `untestable`  | —             | —                 | 1    |
| `A22`     | pending | `untestable`  | —             | —                 | 1    |
| `A23`     | stale   | `skipped`     | `T14/T17/T22` | —                 | 2    |
| `A24`     | stale   | `skipped`     | `T16/T27`     | —                 | 2    |
| `A25`     | pending | `untestable`  | —             | `ACC-01/02/07`    | 1    |
| `A26`     | pending | `untestable`  | —             | —                 | 2    |
| `A27`     | stale   | `skipped`     | `T02/T11`     | `OPS-09`          | 2    |
| `A28`     | pending | `untestable`  | —             | —                 | 1    |
| `A29`     | stale   | `skipped`     | `T08`         | —                 | 2    |
| `A30`     | stale   | `skipped`     | `T21`         | —                 | 3    |
| `A31`     | pending | `untestable`  | —             | `OPS-06`          | 1    |
| `A32`     | pending | `untestable`  | —             | —                 | 2    |
| `A33`     | pending | `untestable`  | —             | —                 | 2    |
| `A34`     | stale   | `skipped`     | `T04/T25/T27` | `COST-02`         | 2    |
| `A35`     | carried | `skipped`     | `T06/T11`     | `OPS-08`          | 2    |
| `A36`     | pending | `untestable`  | —             | `OPS-09`          | 1    |
| `A37`     | pending | `untestable`  | —             | —                 | 2    |
| `A38`     | stale   | `skipped`     | `T01/T02`     | —                 | 2    |
| `A39`     | stale   | `skipped`     | `T13/T25`     | `COST-02`         | 3    |
| `A40`     | stale   | `skipped`     | `T09/T27`     | `COST-02`         | 3    |

**Open items: 117 across the 64 ids** (23×1, 29×2, 12×3 per id). Full text per id is the `gaps`
array in the [manifest](../plans/m18-evidence-manifest.json). The 56 distinct cited titles, each
file's last commit on `main` and its citing ids are in that manifest and in parent commit
`2cca108f…`; the 30 `sourceReferences` files are context only, never evidence. `ACC-06` points
at [docs/evidence/m12-541-manual-a11y-certification-2026-10-06.md](m12-541-manual-a11y-certification-2026-10-06.md).

## Packaged and deployed candidates

Candidate references: **0**; `compatibility.contractVersions`: **empty**. No committed JSON here
carries `schema: "adea.evidence.candidate.v1"` — the literal appears only in the manifest's prose
record, never as a candidate envelope. The runner reports `candidates.status: missing` (“No
candidate artifact manifest was supplied, so no packaged or deployed candidate can be bound to a
commit.”). The source candidate line is
`adea@6a7d360cfdf38b05fd1a8336ddca013698f1f35e package 0.106.0`, the source base itself, not a
packaged or deployed artifact. So **all 64 ids are `unavailable` for packaged and deployed
evidence** and `candidate-compatible` stays **0 of 64**; gates `packaged-native` and `deployed`
are open.

## External gates (9) — all open

| Gate                      | Owner                | Why it stays open                                                                                              |
| ------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `native-candidate`        | candidate owners     | No exact candidate head pinned for #1181, #1182, #1177 or #1180 here, so no native artifact binds to a commit. |
| `control-plane-candidate` | control-plane owners | CP #943 has no pinned head here; control-plane is read-only here and its versioning is unpublished.            |
| `packaged-native`         | release owners       | No packaged candidate artifact is published for this milestone; this task does not authorize a release.        |
| `deployed`                | release owners       | No deployed environment is available; this task does not authorize production access.                          |
| `cross-product`           | both product owners  | The joined Adea × control-plane journey needs one exact pair of heads; neither side has one.                   |
| `soak-24h`                | release owners       | A 24-hour soak is not run here; this task does not authorize long paid or production soaks.                    |
| `performance-cost`        | release owners       | Latency, load and cost criteria have no approved thresholds and no meter; nothing is measured.                 |
| `owner-acceptance`        | owner                | The owner daily-driver journey is a human decision; reported open, never inferred.                             |
| `ui-evidence`             | Claude               | UI evidence is supplied by Claude; this runner certifies non-UI evidence only and does not measure UI.         |

## Dependencies and reuse gates (read-only, 2026-10-27)

All open unless marked. Parent (M18.03)
[#1183](https://github.com/adea-ai/adea/issues/1183); this issue
[#1225](https://github.com/adea-ai/adea/issues/1225); tooling child of #1225 (validator only)
[#1253](https://github.com/adea-ai/adea/issues/1253) **closed**;
[#1236](https://github.com/adea-ai/adea/pull/1236) **merged 2026-10-10** (shipped the manifest, the
receipts and the validator). Dependencies:
[#1181](https://github.com/adea-ai/adea/issues/1181) A1,
[#1182](https://github.com/adea-ai/adea/issues/1182) A2,
[#1177](https://github.com/adea-ai/adea/issues/1177) U4,
[#1180](https://github.com/adea-ai/adea/issues/1180) G3,
[control-plane #943](https://github.com/adea-ai/control-plane/issues/943) P3. Reuse gates (all open):
`#42`, `#130`, `#536`, `#475`, `#489`, `#193`, control-plane `#74`, `#188`, `#190`,
`#191`, `#194`, `#195`, `#197`. Control-plane was not read for this map beyond issue states.
Nothing here closed or reopened any of these.

## Remaining evidence gates

1. **Requirement and A-id text is not in the repository.** The #1225 PRD and TDD are external Google
   Docs, so requirement wording, per-id acceptance wording and any text-level match are **unknown**
   here; the inventory's `source` strings are pointers, not the text.
2. **36 of 64 ids map no repository evidence at all** (no test reference, no receipt); each is
   `pending`/`unavailable` with its own open items.
3. **24 ids are stale at the base**: a cited test file changed between `e8b75daa5c…` and
   `6a7d360cfd…`, so its committed receipt no longer describes the file it names. Titles still
   exist at the base (56/56), but no run exists there.
4. **0 source-verified at the base.** No suite was re-run; `--run` was not used. A source-verified
   row needs the pinned commands re-executed at `6a7d360cfd` (the two A09 DB-backed files need a
   disposable database per
   [docs/plans/m18-evidence-manifest.md](../plans/m18-evidence-manifest.md)).
5. **No entry can reach `repo-verified`**: all 64 are `coverage: partial` with empty `criteria[]`.
   Completing an entry is a human-authored judgement not made for any id.
6. **No packaged or deployed candidate exists** and no contract version is declared, so
   `candidate-compatible` (0 of 64) cannot move without candidate envelopes bound to exact commits.
7. **9 external gates are open** (table above): `native-candidate`, `control-plane-candidate`,
   `packaged-native`, `deployed`, `cross-product`, `soak-24h`, `performance-cost`,
   `owner-acceptance`, `ui-evidence`.
8. **Every dependency and reuse gate above is open**, including control-plane #943.
9. **The manifest pin `e8b75daa5c…` is 383 commits behind the base** (compare `ahead_by: 383`,
   `behind_by: 0`; the runner's `behind: 35` is only this shallow checkout's window). Re-pinning to
   `6a7d360cfd…` and regenerating all 27 receipts there is a separate, unmade change; this map does
   not edit the manifest, the receipts or any snapshot.

## Reproduction

```sh
git rev-parse HEAD
node scripts/evidence-manifest.mjs
node scripts/evidence-manifest.mjs --strict
bun scripts/evidence-candidate-certification.mjs
bun scripts/evidence-candidate-certification.mjs --json
git status --porcelain   # must stay empty
```

Neither runner executes product tests without `--run`, and `--run` was not used here.

## Checks for this document

- `bun run format:check` — **pass**, “All matched files use the correct format” (oxfmt, 3203
  files). This file was written, then normalised with
  `oxfmt --write docs/evidence/1225-requirement-evidence-map-2026-10-26.md`.
- `bun test scripts/docs-boundary.test.ts` — **pass**, 4 pass, 0 fail, 15 expect() calls. The link
  check first rejected a directory link to `docs/plans/m18-evidence-runs/`; the doc now links T01's
  concrete receipt file instead.
- Cross-check of this matrix against parent blob `2cca108f…` — **pass**, 15/15: 64 rows (24 REQ +
  40 A) in original order; per-row status, disposition, evidence T-codes, provenance ids and open
  counts all match; A09 alone carries the †; all 27 receipt codes and all 21 criteria present; 117
  open items; 9 external gates; 22 dependency/reuse ids; 8 exact SHAs; no completion claims; 7
  relative links resolve; filename note present.
- `bun run lint`, `typecheck`, `build`, product tests — **not run**: this revision is
  documentation only and changes no product code, test or snapshot; no suite was re-run for this map.

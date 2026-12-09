# #1225 local-first evidence map — 2026-10-31

Re-points the 24 requirement ids and A01–A40 named by
[#1225](https://github.com/adea-ai/adea/issues/1225) (parent
[#1183](https://github.com/adea-ai/adea/issues/1183)) at current `main` after the move to
local-first execution. It replaces the 2026-10-26 map
([1225-requirement-evidence-map-2026-10-26.md](1225-requirement-evidence-map-2026-10-26.md)),
whose receipts were pinned to `e8b75daa…` and pointed at hosted lead paths that no longer exist.

This is a readiness map. It certifies nothing and closes no issue: #1225 and #1183 stay open.

- **Pin:** `adea` at `13e103ad2f55fc2b64c42a2d1da9a79e40d946af`, the source of the signed daily
  `v0.143.1` (see [Re-pin at the v0.143.1 candidate, 2026-11-27](#re-pin-at-the-v01431-candidate-2026-11-27)).
  Earlier pins, kept for the history below: `2de0a369…` (2026-11-20), `2aa27379…` (2026-11-09) and
  `173b007b931d4fcdb6588a86361a39ac8733f6e1`
  (`feat(pi): say when this machine can't run the lead's profile`), the head of the Pi stack
  queued on `main` `f9aacd77` (#1874): the device Octy lead pin and residency tests (octy-pin) and
  the lead-profile state. It was first pinned at `ec8b8dcc…` (#1819); see
  [Refresh, later on 2026-10-31](#refresh-later-on-2026-10-31).
- **control-plane pin:** `fcddfee084a182f74cb92f8a8f1f174503e73b7c` (`workspace-v10.1.11`, the
  candidate's pi-host), from 2026-11-29.
- **Manifest:** [docs/plans/m18-evidence-manifest.json](../plans/m18-evidence-manifest.json).
- **Validator:** [scripts/evidence/evidence-manifest.mjs](../../scripts/evidence/evidence-manifest.mjs) (merged by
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

## Re-pin at the v0.143.1 candidate, 2026-11-27

Re-pinned to `13e103ad2f55fc2b64c42a2d1da9a79e40d946af`, the `sourceSha` of the signed daily
`v0.143.1` (`daily-macos-arm64.json`, run `20261127180312`, asset
`Adea-v0.143.1-macos-arm64.app.tar.zst` sha256 `a4689dc8…e63c`, DMG sha256 `da8366f7…d1c`). It is
the first signed build with every fix for the 2026-11-25 failures: control-plane !153 and !154 and
adea !548 through the pi-host pin `workspace-v10.1.11`, the native-window fix (adea !640) and the
two tests from adea !631. A candidate envelope counts only when its `sources` equal the pin, so the
live and packaged runs must use exactly this build (see [Runs left](#runs-left)).

Every receipt was regenerated at the pin with Bun 1.4.5 (the `packageManager` pin): the 88 existing
ones and one new one, 89 in all, every one passing. The 21 DB-backed files ran on a disposable
PostgreSQL 16.15 instance initialised with `infra/postgres/init/001-roles.sql` and migrated with
`bun run --cwd packages/db db:verify` (85 migrations); the restore and capture suites provisioned
their databases on a second disposable instance through `MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL`.

- **REQ-131 and A30 are now `repo-verified`.** Their only gaps are closed by the tests from adea
  !631: `packages/workspace-ui/tests/unit/composer-reconnect-draft.test.tsx` (new receipt) and the
  "link preservation across a migration (A30)" block of
  `packages/db/tests/unit/migration-snapshot-comparator.test.ts`. Both entries are `complete`
  with criteria.
- **A37:** the cited Claude isolation test was renamed by 88d7c838 ("load Claude project MCP
  servers only where Claude trusts the folder") and is cited by its new title, "the spawned process
  gets the isolation flags; an opted-in workspace gets the project sources only where Claude trusts
  it". A37 keeps its two gaps.
- Receipt counts that grew with main: `pi-device` 61 to 63, `relay-lead-turn` 14 to 15,
  `migration-snapshot-comparator` 106 to 109, `lead-turn-state` 76 to 78.

`node scripts/evidence/evidence-manifest.mjs` at the new pin:

```text
{"pending":43,"invalid":0,"repo-verified":21,"candidate-compatible":0}
dispositions: {"repo-evidence":28,"needs-live-run":17,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

## Live runs on main builds, 2026-11-27 and 2026-11-28

The live acceptance thread ran the Local profile on the owner's Mac against scratch builds of
`main`, not the signed candidate. They certify nothing here: a candidate envelope counts only when
its `sources` equal the pin (`13e103ad…`), so no receipt, status or disposition moves. They do show
which rows the product now passes, and they change which build the candidate runs should use.

- **Builds:** adea `main` at `436661a82` (pi-host `workspace-v10.1.11`), `37338731b`
  (`workspace-v10.1.20`), `a9ddffb49` (`workspace-v10.1.21`) and `80182f07` (`workspace-v10.1.23`),
  each with a bundled `pi-host.js` matching its pin. App version 0.143.1, scratch identifier
  `dev.adea.desktop.livecert`, a fresh data directory, OpenCode Go (`mimo-v2.6-flash`) on the
  owner's key. control-plane.sqlite schema 11.
- **Records:** [adea#4](https://gitlab.com/adea-ai/ade/adea/-/work_items/4),
  [adea#15](https://gitlab.com/adea-ai/ade/adea/-/work_items/15),
  [control-plane#14](https://gitlab.com/adea-ai/ade/control-plane/-/work_items/14) and
  [control-plane#16](https://gitlab.com/adea-ai/ade/control-plane/-/work_items/16), all closed on
  these runs. The run files are on the owner's Mac (`~/Developer/adea-evidence/livecert-2026-11-27/`
  and `livecert-2026-11-28/`). None of it is committed here.

| Step or id                                         | Result on `main`  | What the runs showed                                                                                                                                                                                                                                                          |
| -------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lead-turn`                                        | passed, partly    | A triple submit made one execution. A provider outage failed closed with one reconnect and no failover ("Model provider unreachable · Nothing more will run.", then "Timed out"). Keys revoked. Not recorded: blocked before a key, and the A33 management call.              |
| `child-session` (A08, A15)                         | passed, one child | One funded child ran on the real provider and its full 11,329-character result reached the lead once (control-plane !202; before it, results over 1 KB were dropped). Two children while the person types: not recorded.                                                      |
| `child-cancel` (REQ-132, A17, A18)                 | passed            | Cancel job ended the child `cancelled` in 15 ms and the lead completed. Stopping the lead with a child running ended the lead `cancelled`; the child completed and kept its result, with one `delegation.completed`. A hung child ended at its deadline (control-plane !200). |
| `cap-and-alert`                                    | passed, partly    | Budget exhaustion was refused before anything ran ("Spend limit reached · Nothing ran."), with no reservation and no charge. Not recorded: the alert before the refusal, and the refusal with two children running.                                                           |
| `relay-approval` (A23, A36)                        | not run           | No second device in these runs.                                                                                                                                                                                                                                               |
| A12 (Open in Dev)                                  | passed            | Open in Dev shows the same RuntimeSession, and reads stay 200 after the 30-minute intent expiry.                                                                                                                                                                              |
| A16 (crash mid-turn)                               | passed            | pi-host kill and app SIGKILL with a child running; relaunch reconciles PTY and ACP runs; the final ledger has 0 running executions.                                                                                                                                           |
| REQ-134, A24 (reconnect)                           | passed, partly    | Host offline: "Not responding · … Nothing ran." in 10 s, the picker shows offline, Retry works after it returns. SSE and event-stream reconnect pass. Two tabs plus a throttled client: not recorded.                                                                         |
| REQ-135, REQ-136, A25 (accessibility)              | passed            | Keyboard, screen reader, 200% zoom and reduced motion pass; axe-core finds 0 violations on the Agent conversation and Dev view, also at 200%.                                                                                                                                 |
| A29 (upgrade with work open)                       | passed            | A profile made by the `workspace-v10.1.11` build opens on the `workspace-v10.1.20` build with nothing to migrate; all 25 executions and the encrypted transcript read back, and a new turn completes. The rollback direction also opens.                                      |
| REQ-059, A03, A19, A20, A22, A32, REQ-153, REQ-174 | not run           | Vault lane, persona isolation, restart with a pending approval, kill after an external write, native subscription, full workflow pass, device instrumentation and a migration report were not part of these runs.                                                             |

### Which build the candidate runs use

The signed daily `v0.143.1` bundles `workspace-v10.1.11`. Several fixes the runs above depended on
landed after it: control-plane !200 (a hung child ends at its deadline), !202 (child results over
1 KB reach the lead; budgets settle), !204 (the children read no longer serves `dispatched` for up
to 20 s) and !208 (a provider outage fails closed), and adea !687, !691, !699, !711, !716, !718 to !721,
!723, !725, !727, !729 and !732. `main` now pins `workspace-v10.1.23`. On `v0.143.1` the
child-session, child-cancel and offline rows would fail for reasons already fixed, so the
[runs left](#runs-left) move to the next signed daily. Before they run, the manifest is re-pinned at
that daily's `sourceSha` (from its `daily-macos-arm64.json`), with every receipt regenerated there.
Until then the pin stays at `13e103ad…`.

## Owner rulings and control-plane mapping, 2026-11-29

The lead decided the open owner questions for the owner on 2026-11-29
([adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11)). The manifest now applies them and
maps a second repository, `control-plane`, so the cross-repo evidence is receipted rather than cited.

- **`control-plane` repository:** pinned at `fcddfee084a182f74cb92f8a8f1f174503e73b7c`, the
  `workspace-v10.1.11` tag that the `v0.143.1` candidate bundles as pi-host, with root
  `f4deb08eba7ccaa16c46a34afa3bc040cc5aa709`. It declares `remote`
  (`https://gitlab.com/adea-ai/ade/control-plane.git`), so the authorized read clones it from
  GitLab; the validator accepts only an HTTPS `.git` URL on gitlab.com or github.com there. Five
  receipts were generated at that commit with Bun 1.4.5, each from its package directory
  (`cd <package> && bun test <file> --reporter=junit --reporter-outfile=junit.xml`), all passing:

  | Receipt                                                          | Ids     | Tests |
  | ---------------------------------------------------------------- | ------- | ----- |
  | `apps/control-api/src/pi-durable/pi-durable-lead-target.test.ts` | A13     | 24    |
  | `apps/control-api/src/pi-durable/current-tool-authority.test.ts` | A37     | 16    |
  | `apps/control-api/src/pi-durable/lead-preparation.test.ts`       | A38     | 32    |
  | `packages/pi-durable-adapter/src/journal-secret-canary.test.ts`  | A38     | 4     |
  | `packages/model-gateway/src/byo-eligibility-rules.test.ts`       | REQ-108 | 10    |

- **A05:** closes on lead dispatch with qualified identity covered by a passing test on the
  candidate. `group-channels` "two-workspace authorized group: same-name Agents keep qualified
  identity and dispatch correctly" is that test. `complete`, `repo-verified`.
- **A35:** met by permanent deletion gated on verified cleanup, which fails closed
  (`desktop-workspace-deletion` and `workspace-deletion`). `complete`, `repo-verified`.
- **REQ-177:** [m18-restoration-limits.md](m18-restoration-limits.md) is accepted. A document cannot
  be receipted, so the entry stays `partial` with the acceptance recorded in its gap; the id is
  closed on that record.
- **A38:** a secret canary stays out of the Pi durable admission, progress and session rows and out
  of lead preparation (control-plane). `complete`, `repo-verified`.
- **REQ-108:** the control-plane rule "a native subscription entitlement never satisfies a hosted or
  BYO API inference" is receipted. `complete`, `repo-verified`.
- **A13:** the hand-off audit ("194: a hand-off dispatch writes one audit row with actor,
  controller, target and generation" and "194: a user stop writes no return row while cancelling,
  and one once it is cancelled") is receipted. It stays `partial` on its other gap: attach and
  review write no audit row, and the rulings did not decide that.
- **A37:** pi-host tool authority ("authority cannot create approval and pending approval cannot
  reach an effect", "current product or scope revocation denies every guarded boundary") is
  receipted. It stays `partial` on native harnesses other than Claude, which needs a product
  decision and a live Mac check.

`node scripts/evidence/evidence-manifest.mjs` (control-plane read from GitLab):

```text
{"pending":39,"invalid":0,"repo-verified":25,"candidate-compatible":0}
dispositions: {"repo-evidence":28,"needs-live-run":17,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

At the next re-pin the `control-plane` pin moves with `adea`: to the commit of the pi-host tag in
`pi-host-pin.json` at the new `adea` pin, with these five receipts regenerated there.

## Rulings on A13 and A37, 2026-11-29

The lead ruled on the two ids the earlier rulings left open
([adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11)).

- **A13 is `complete`, `repo-verified`.** The ruling: attach and review are presentation-only
  states with no durable effect, so they need no audit row. A13 is met when every state-changing
  action writes an audit row with a passing test. The controller's state-changing actions are the
  hand-off and its return, and the control-plane receipt at the pin covers both:
  - "194: a hand-off dispatch writes one audit row with actor, controller, target and generation"
  - "194: redelivery, a fresh-key retry, concurrent duplicates and a lead stop add no row"
  - "194: the audit row and the receipt commit together or not at all"
  - "194: a user stop writes no return row while cancelling, and one once it is cancelled"
  - "194: a recorded outcome never changes, and a return needs its audit context"
  - "194: the audit has no update or delete path"

  The entry now lists criteria for these, plus the two adea hand-off journey tests.

- **A37 stays `partial`.** The ruling sets the MVP scope: a harness Adea launches picks up none of
  the person's own hooks or MCP config unless Adea passes it. Claude is proven. OpenCode and Codex
  each need a test that launches them with a planted user hook and MCP config and shows that it is
  not loaded. The live Mac check confirms it.

  At the pin both leaked. On Linux with codex-cli 0.172.0 and opencode 1.19.6, the following ran
  in a launch from Adea:
  - a planted user MCP server and a trusted project MCP server
  - Codex hooks and its notify program
  - an OpenCode plugin

  adea !755 fixes both launchers, over ACP and in a terminal. Each launch lists what the harness
  would load with its own config command and turns each item off. A launch whose listing cannot
  be read is refused. Its tests, `apps/desktop/tests/harness-native-config-isolation.test.ts` and
  the real-binary `harness-native-config-isolation.real.test.ts`, are after the pin. They become
  receipts at the next re-pin. The live Mac check is queued with the S1 device run.

`node scripts/evidence/evidence-manifest.mjs`:

```text
{"pending":38,"invalid":0,"repo-verified":26,"candidate-compatible":0}
dispositions: {"repo-evidence":28,"needs-live-run":17,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

## Re-pin on GitLab main, 2026-11-20

Re-pinned to `2de0a369c7439373d12c5a696ac3332676a0949b`, GitLab `main` on 2026-11-20
([adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11)). A second history rewrite gave the
repository the root commit `52b1a9c9…`, and the old pin `2aa27379…` is no longer in it, so the
committed manifest no longer validated at all ("sourceSha … is not a commit in its local
checkout") and the four pinned-history tests in `scripts/evidence/evidence-manifest.test.ts` were skipped.
The manifest's identity root, the root those tests expect and their "older revision" fixture
(`8bfe7092…`, the commit that receipted the DB-backed suites) now name commits in the current
history, and all four run again.

Every receipt was regenerated at the new pin: the 73 existing ones and 15 new ones for the tests
that close repo gaps, 88 in all, every one passing. The 21 DB-backed files ran on a disposable
PostgreSQL 16.15 instance initialised with `infra/postgres/init/001-roles.sql` and migrated with
`bun run --cwd packages/db db:verify` (84 migrations), with the same role split as on 2026-11-09.
Each envelope records its exact command.

Titles renamed on main since the last pin, now cited by their current wording:

- `apps/web/test/agent-profile-availability.test.ts`: "the built-in device lead pin is available at
  any revision" (the catalog was removed, so the check is a synchronous, response-local function
  with no catalog to call). "empty inventory never calls scope or catalog" is gone and is no longer
  cited; REQ-005 now rests on the zero-model-call journey instead.
- `apps/web/test/agent-profile-pin.test.ts`: "admits the exact device lead pin" and "refuses every
  other pin: no served Control Plane resolves workspace profiles".
- `packages/workspace-ui/tests/unit/lead-conversation-model.test.ts`: "a committed message clears
  the draft, lead turn or not; a changed audience keeps it". This is a behaviour change (e2d08503):
  a message the server accepted is in the transcript, so its draft clears even when its lead turn
  is setup-blocked. REQ-119 now cites the DB-backed "the blocked lead keeps its saved message and
  has no prepared runtime" for what is kept.

The REQ-059 and A39 gap "only OpenAI keys go to the local pi-host" was stale: the cited test is
gone, and `pi-device-local-credentials.test.ts` now shows other providers taken by the host
("nobody names the connector: a sent connector reference is refused, Anthropic is taken") and a
key the host cannot take refused, never sent anywhere. The gap is dropped; both ids keep their
packaged or live disposition.

`node scripts/evidence/evidence-manifest.mjs` at the new pin:

```text
{"pending":45,"invalid":0,"repo-verified":19,"candidate-compatible":0}
dispositions: {"repo-evidence":28,"needs-live-run":17,"needs-packaged-candidate":16,"superseded":3,"unassigned":0}
certification: incomplete (0 of 64 candidate-compatible)
```

Volume: 254 test references (212 distinct titles in 88 files) and 176 execution references to 88
receipts, all at the pin. No title is cited as source text only any more.

### Repo-gap outcomes, 2026-11-20

The 23 `partial` ids whose disposition was `repo-evidence` on 2026-11-11. "Complete" means the id
is now `repo-verified`: every gap is closed by a receipted test at the pin, and its criteria are in
the manifest. Live and packaged steps run on the newest daily on the owner's Mac.

| Id        | Outcome                        | Evidence at the pin, or what is left                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `REQ-005` | complete                       | `packages/data/tests/unit/zero-model-call-journey.test.ts` "browse, reconnect and opening a transcript make zero model, catalog or lead-execution calls", with the Home, availability and blocked-lead tests.                                                                                                                                                                                                                        |
| `REQ-033` | complete                       | `packages/dev-view/tests/ai-elements-composition.test.ts` "the composition list names exactly the patterns of the coverage matrix", plus the shared-UI lint guard. The 22 per-pattern tests have template titles, so they are not cited by title; all 23 tests in the file pass in its receipt. #811 is disposed per adea#33.                                                                                                        |
| `REQ-108` | partial, repo gap (cross-repo) | Native-only versus API-key eligibility is receipted here (`lead-model-state`, `relay-model-connections`). The registry rule itself is in control-plane (`packages/model-gateway/src/byo-eligibility-rules.test.ts`, "a native subscription entitlement never satisfies a hosted or BYO API inference"), which the manifest does not map.                                                                                             |
| `REQ-119` | live run (`cap-and-alert`)     | Everything else is receipted; only the device cap and alert remedy is left.                                                                                                                                                                                                                                                                                                                                                          |
| `REQ-130` | complete                       | `packages/workspace-ui/tests/unit/workspace-list-masking.test.tsx`: masked Agents, Projects and task assignees, and the empty-workspace creation actions.                                                                                                                                                                                                                                                                            |
| `REQ-131` | partial, repo gap              | Offline and returned drafts (`chat-handoff-model`) and a turn queued for an offline machine (`relay-lead-turn`) are receipted. Left: no test reconnects with an unsent draft in the composer and asserts it is not sent.                                                                                                                                                                                                             |
| `REQ-133` | live run (`lead-turn`)         | A real provider failure on the device keeping draft, transcript and receipts.                                                                                                                                                                                                                                                                                                                                                        |
| `REQ-177` | partial, owner acceptance      | [m18-restoration-limits.md](m18-restoration-limits.md) is the record, cited as a source reference. A document cannot be receipted, so the id closes on the owner accepting it.                                                                                                                                                                                                                                                       |
| `A04`     | complete                       | `apps/web/test/account-directory-pages.test.ts` "account inbox unread counts stay with their own workspace across workspace switches".                                                                                                                                                                                                                                                                                               |
| `A05`     | partial, owner decision        | `packages/db/tests/integration/group-channels.test.ts` "two-workspace authorized group: same-name Agents keep qualified identity and dispatch correctly" and `group-agent-candidates` are receipted. Group turns dispatch to the single lead, never by name, so no test dispatches to one of two same-named Agents. The owner decides whether that closes A05 or names the path to test.                                             |
| `A09`     | complete                       | `packages/db/tests/unit/artifact-reference-policy.test.ts` "sending an exactly granted current version into a group is held and denied, never delivered".                                                                                                                                                                                                                                                                            |
| `A11`     | complete                       | `relay-lead-turn` "an Agent re-pinned during an active attempt is never re-handed to the machine …" and the DB-backed `lead-turn-product` "re-pinning the lead during an active attempt keeps the admitted pin …", with the renamed pin-admission tests.                                                                                                                                                                             |
| `A13`     | partial, repo gap (cross-repo) | The hand-off and return audit now exists in control-plane (control-plane#194, `apps/control-api/src/pi-durable/pi-durable-lead-target.test.ts`), which the manifest does not map. Attach and review are presentation states with no controller transition; the owner confirms that meets A13.                                                                                                                                        |
| `A14`     | complete                       | `apps/desktop/tests/dev-runtime-files-provider.test.ts` "two concurrent writers on one worktree file: exactly one lands, the other is refused until it re-reads".                                                                                                                                                                                                                                                                    |
| `A21`     | complete                       | Fixed since 2026-11-11 (adea#261): per-family `usage` and `cancel_confirmed` (`claude-stream-driver` "each family declares only what its lane really provides"), stop stays requested until confirmed and resume refused without the capability (`dev-runtime-follow-up-register`), and no Resume offered in the UI (`harness-status-model`, `history-all-sessions`).                                                                |
| `A23`     | live run (`relay-approval`)    | The rendered offline waiting state is asserted by the Playwright spec `apps/web/e2e/group-addressing.spec.ts` (a source reference; the validator only receipts `*.test.*` files). In-app session approval is the live step.                                                                                                                                                                                                          |
| `A27`     | complete                       | `packages/db/tests/unit/retention-policy.test.ts` "an offline native executor keeps native transcript deletion pending and never verified" and "one completed executor cannot mask an offline executor for the same store coverage".                                                                                                                                                                                                 |
| `A30`     | partial, repo gap              | Lost read state is receipted (comparator "a regressed read frontier is lost read state, per channel and per thread", DB-backed `migration-snapshot-domains`). Left: link preservation across a migration is not compared.                                                                                                                                                                                                            |
| `A34`     | complete                       | `workspace-lead-setup` "with the lead setup-blocked, a signed-in native child is startable and a signed-out one shows its sign-in remedy" (fixture). A real signed-in native subscription stays with A22 (packaged).                                                                                                                                                                                                                 |
| `A35`     | partial, repo gap              | Home lead deletion refused: Playwright spec `apps/web/e2e/home-readiness-real.spec.ts` (source reference). Left: permanent deletion of a non-Home lead failing closed is not tested.                                                                                                                                                                                                                                                 |
| `A37`     | partial, repo gap and live     | Host side receipted: `acp-stdio-tool-consent` "a changed harness configuration gains no effect …", and Claude now spawns with `--setting-sources ""` and `--strict-mcp-config` until a workspace opts in (adea#262; `claude-stream-driver`, `dev-runtime-follow-up-register`). Left: pi-host tool policy (control-plane), and other native harnesses' own hooks and MCP config, which needs a product decision and a live Mac check. |
| `A38`     | partial, repo gap (cross-repo) | Logs and export receipted: `vps-provider-key-canary` and `portable-export-authenticated-path`. Left: secret exclusion from pi-host recovery and model-context preparation, in control-plane.                                                                                                                                                                                                                                         |
| `A40`     | live run (`cap-and-alert`)     | Quota exhaustion after selection on the device.                                                                                                                                                                                                                                                                                                                                                                                      |

Summary: 10 complete (REQ-005, REQ-033, REQ-130, A04, A09, A11, A14, A21, A27, A34); 4 moved to
the live run (REQ-119, REQ-133, A23, A40); 9 still partial with a named gap: 3 whose evidence is in
control-plane (REQ-108, A13, A38), 3 needing a new test here (REQ-131, A30, A35), A37 (control-plane
plus a live check), and 2 waiting on an owner ruling (REQ-177, A05).

A recurring gap is that control-plane evidence cannot be cited: the manifest maps one repository.
Adding a `control-plane` repository key with its own pin and receipts would let REQ-108, A13, A37
and A38 cite their control-plane tests; the validator already supports more than one repository
(`--repo <key>=<path>`), but the default run would then need a control-plane checkout.

## Re-pin on GitLab main, 2026-11-09

Re-pinned to `2aa27379d0d3d93219f68f8226e923b3e19a24a0`, GitLab `main` after the move to GitLab
(issue [adea-ai/ade/adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11), formerly
#1225). All 57 receipts were regenerated there and all passed; no test reference changed.

The GitLab history rewrite gave the repository a new root commit, `707e40a7…` (it was
`663f2bd9…`, with the same subject). The manifest's identity root and the two validator tests that
named pre-rewrite commits now use the rewritten ones (`707e40a7…`, and `3e3ad172…` for the old
release commit `34e173df…`). Before this change the validator refused a GitLab checkout with
"root 663f2bd9… absent", and `scripts/evidence/evidence-manifest.test.ts` failed one test on that checkout.

`node scripts/evidence/evidence-manifest.mjs --local-only` at the new pin:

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
`scripts/evidence/evidence-manifest.test.ts` ("a different immutable root is refused by the identity check")
cannot fetch it.

## Validator counts, before and after

Before: the validator as merged, on the manifest as merged (`node scripts/evidence/evidence-manifest.mjs`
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

After the refresh (pin `173b007b`, `node scripts/evidence/evidence-manifest.mjs --local-only`):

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
- `needs-live-run`: the in-app live run on the newest daily. Its steps are `lead-turn`,
  `child-session`, `child-cancel`, `cap-and-alert` and `relay-approval`.
- `needs-packaged-candidate`: a packaged or deployed candidate run.
- `superseded`: no longer applies; links name the PRs that replaced it.

## Matrix — 64 ids

At pin `2de0a369`. Every cited title passed in a receipt generated at the pin; no title is cited as
source text only.

| Id        | Disposition                | Closes with                                | Validator status | Titles (receipted / source-only) | Test files |
| --------- | -------------------------- | ------------------------------------------ | ---------------- | -------------------------------- | ---------- |
| `REQ-005` | `repo-evidence`            | —                                          | repo-verified    | 5 run / 0 source-only            | 5          |
| `REQ-012` | `repo-evidence`            | —                                          | repo-verified    | 5 run / 0 source-only            | 1          |
| `REQ-033` | `repo-evidence`            | —                                          | repo-verified    | 4 run / 0 source-only            | 2          |
| `REQ-059` | `needs-packaged-candidate` | packaged candidate                         | pending          | 6 run / 0 source-only            | 3          |
| `REQ-108` | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 8 run / 0 source-only            | 4          |
| `REQ-118` | `needs-live-run`           | live run: `lead-turn`, `cap-and-alert`     | pending          | 6 run / 0 source-only            | 4          |
| `REQ-119` | `needs-live-run`           | live run: `cap-and-alert`                  | pending          | 8 run / 0 source-only            | 6          |
| `REQ-120` | `needs-live-run`           | live run: `lead-turn`, `child-session`     | pending          | 3 run / 0 source-only            | 2          |
| `REQ-130` | `repo-evidence`            | —                                          | repo-verified    | 8 run / 0 source-only            | 5          |
| `REQ-131` | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 8 run / 0 source-only            | 5          |
| `REQ-132` | `needs-live-run`           | live run: `child-cancel`                   | pending          | 6 run / 0 source-only            | 4          |
| `REQ-133` | `needs-live-run`           | live run: `lead-turn`                      | pending          | 5 run / 0 source-only            | 4          |
| `REQ-134` | `needs-packaged-candidate` | packaged candidate                         | pending          | 4 run / 0 source-only            | 4          |
| `REQ-135` | `needs-packaged-candidate` | packaged candidate                         | pending          | 0 run / 0 source-only            | 0          |
| `REQ-136` | `needs-packaged-candidate` | packaged candidate                         | pending          | 0 run / 0 source-only            | 0          |
| `REQ-150` | `needs-live-run`           | live run: `cap-and-alert`                  | pending          | 1 run / 0 source-only            | 1          |
| `REQ-151` | `needs-live-run`           | live run: `cap-and-alert`                  | pending          | 1 run / 0 source-only            | 1          |
| `REQ-153` | `needs-packaged-candidate` | packaged candidate                         | pending          | 0 run / 0 source-only            | 0          |
| `REQ-154` | `repo-evidence`            | —                                          | repo-verified    | 3 run / 0 source-only            | 1          |
| `REQ-155` | `superseded`               | superseded (see below)                     | pending          | 0 run / 0 source-only            | 0          |
| `REQ-174` | `needs-packaged-candidate` | packaged candidate                         | pending          | 4 run / 0 source-only            | 2          |
| `REQ-175` | `superseded`               | superseded (see below)                     | pending          | 0 run / 0 source-only            | 0          |
| `REQ-176` | `repo-evidence`            | —                                          | repo-verified    | 2 run / 0 source-only            | 1          |
| `REQ-177` | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 0 run / 0 source-only            | 0          |
| `A01`     | `repo-evidence`            | —                                          | repo-verified    | 5 run / 0 source-only            | 4          |
| `A02`     | `repo-evidence`            | —                                          | repo-verified    | 4 run / 0 source-only            | 4          |
| `A03`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 1 run / 0 source-only            | 1          |
| `A04`     | `repo-evidence`            | —                                          | repo-verified    | 4 run / 0 source-only            | 2          |
| `A05`     | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 6 run / 0 source-only            | 6          |
| `A06`     | `repo-evidence`            | —                                          | repo-verified    | 2 run / 0 source-only            | 2          |
| `A07`     | `repo-evidence`            | —                                          | repo-verified    | 4 run / 0 source-only            | 4          |
| `A08`     | `needs-live-run`           | live run: `lead-turn`, `child-session`     | pending          | 1 run / 0 source-only            | 1          |
| `A09`     | `repo-evidence`            | —                                          | repo-verified    | 6 run / 0 source-only            | 3          |
| `A10`     | `repo-evidence`            | —                                          | repo-verified    | 3 run / 0 source-only            | 3          |
| `A11`     | `repo-evidence`            | —                                          | repo-verified    | 9 run / 0 source-only            | 5          |
| `A12`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 2 run / 0 source-only            | 2          |
| `A13`     | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 2 run / 0 source-only            | 1          |
| `A14`     | `repo-evidence`            | —                                          | repo-verified    | 4 run / 0 source-only            | 3          |
| `A15`     | `needs-live-run`           | live run: `lead-turn`, `child-session`     | pending          | 6 run / 0 source-only            | 4          |
| `A16`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 2 run / 0 source-only            | 2          |
| `A17`     | `needs-live-run`           | live run: `child-session`, `child-cancel`  | pending          | 3 run / 0 source-only            | 3          |
| `A18`     | `needs-live-run`           | live run: `lead-turn`, `child-cancel`      | pending          | 3 run / 0 source-only            | 2          |
| `A19`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 2 run / 0 source-only            | 1          |
| `A20`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 2 run / 0 source-only            | 2          |
| `A21`     | `repo-evidence`            | —                                          | repo-verified    | 10 run / 0 source-only           | 4          |
| `A22`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 1 run / 0 source-only            | 1          |
| `A23`     | `needs-live-run`           | live run: `relay-approval`                 | pending          | 4 run / 0 source-only            | 4          |
| `A24`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 2 run / 0 source-only            | 2          |
| `A25`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 1 run / 0 source-only            | 1          |
| `A26`     | `needs-live-run`           | live run: `cap-and-alert`, `child-session` | pending          | 1 run / 0 source-only            | 1          |
| `A27`     | `repo-evidence`            | —                                          | repo-verified    | 8 run / 0 source-only            | 6          |
| `A28`     | `superseded`               | superseded (see below)                     | pending          | 0 run / 0 source-only            | 0          |
| `A29`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 3 run / 0 source-only            | 2          |
| `A30`     | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 5 run / 0 source-only            | 4          |
| `A31`     | `repo-evidence`            | —                                          | repo-verified    | 3 run / 0 source-only            | 2          |
| `A32`     | `needs-packaged-candidate` | packaged candidate                         | pending          | 2 run / 0 source-only            | 2          |
| `A33`     | `needs-live-run`           | live run: `lead-turn`                      | pending          | 0 run / 0 source-only            | 0          |
| `A34`     | `repo-evidence`            | —                                          | repo-verified    | 9 run / 0 source-only            | 6          |
| `A35`     | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 3 run / 0 source-only            | 2          |
| `A36`     | `needs-live-run`           | live run: `relay-approval`                 | pending          | 5 run / 0 source-only            | 5          |
| `A37`     | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 7 run / 0 source-only            | 5          |
| `A38`     | `repo-evidence`            | repo gap (see 2026-11-20 outcomes)         | pending          | 8 run / 0 source-only            | 7          |
| `A39`     | `needs-live-run`           | live run: `lead-turn`                      | pending          | 13 run / 0 source-only           | 8          |
| `A40`     | `needs-live-run`           | live run: `cap-and-alert`                  | pending          | 5 run / 0 source-only            | 4          |

Gaps, notes and exact titles for each id are in the
[manifest](../plans/m18-evidence-manifest.json).

## Live run on the newest daily

Adea has no dev builds any more; the live run uses the newest daily on the owner's Mac.

| Step             | Ids it closes or completes                         |
| ---------------- | -------------------------------------------------- |
| `lead-turn`      | REQ-118, REQ-120, REQ-133, A08, A15, A18, A33, A39 |
| `child-session`  | REQ-120, A08, A15, A17, A26                        |
| `child-cancel`   | REQ-132, A17, A18                                  |
| `cap-and-alert`  | REQ-118, REQ-119, REQ-150, REQ-151, A26, A40       |
| `relay-approval` | A23, A36                                           |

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

## Packaged-candidate run, 2026-11-25

The first in-app run against a packaged build, on the owner's Mac
([adea#11](https://gitlab.com/adea-ai/ade/adea/-/work_items/11)). It certifies nothing and changes
no disposition: the build was an unsigned scratch bundle, not a signed daily, so every step below
still has to pass on the newest daily. It records what the packaged app does today and which defect
each failing id now waits on. The manifest is unchanged: a scratch build is not candidate
evidence, so no receipt, status or disposition moves.

- **Build:** adea `main` at `ac73452e9a19d42f6d12a0256890da53867ccec3`, Adea 0.143.0,
  `Adea-dev.app` with the scratch identifier `dev.adea.desktop.livecert` (not installed). pi-host
  `workspace-v9.6.1`, digest matching `pi-host-pin.json`.
- **Isolation:** `ADEA_PROFILE=livecert`, its own `ADEA_DATA_DIR`, `ADEA_SHELL_PORT=4791`, a
  dedicated Postgres, and `CONTROL_PLANE_ORIGIN` on a dead loopback port. Provider OpenCode Go
  (`mimo-v2.6-flash`) on the owner's own key; total spend $0.005171.
- **Driver:** headless Chrome against the app's own loopback origin with the injected bridge (the
  installed-app acceptance lane). The native window rendered black for the whole run
  ([adea#14](https://gitlab.com/adea-ai/ade/adea/-/work_items/14)), so nothing below was seen in
  the native webview.
- **Evidence:** the run's `results.md`, `logs/` and `evidence/` on the owner's Mac
  (`/private/tmp/adea-live-cert-2026-11-25/`). None of it is committed here.

### Live-run steps

| Step             | Result                 | What the run showed                                                                                                                                                                                                                                                  |
| ---------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lead-turn`      | passed (scratch build) | Blocked before a key (`funding_blocked`, no provider contact); after the key, a lead turn completed once on the resolved model and funding, and a double Start made one execution. After revoke the next turn read "Setup blocked · Nothing ran" with no substitute. |
| `child-session`  | passed (scratch build) | One lead ran one real child (researcher); its result was published once (one terminal receipt, one `delegation.completed`), and budgets settled. Only one child ran, not two.                                                                                        |
| `child-cancel`   | failed                 | There is no cancel control while a child runs. Lead "Request cancellation" stayed at "Cancelling" two of two times; the execution stayed `running` past its deadline with its $5 reservation open (adea#4, control-plane#16).                                        |
| `cap-and-alert`  | failed                 | With a $0.0055 cap and $0.005 alert, prepare failed closed (`RUNTIME_UNAVAILABLE`, nothing ran, $0 spent), but the UI stayed on "Preparing" with no cap copy, and no alert was ever raised (adea#10).                                                                |
| `relay-approval` | not run                | No second device.                                                                                                                                                                                                                                                    |

By id: REQ-133, A39 and the refusal half of A40 behaved as specified on the scratch build. A08, A15
and A26 saw one child only; A33's management call was not exercised. REQ-132, A17 and A18 wait on a
child and lead cancel that terminates; REQ-118, REQ-119, REQ-150, REQ-151, A26 and A40 wait on the
cap and alert reaching the UI.

### Packaged ids

| Id                          | Result                 | What the run showed                                                                                                                                                                                      |
| --------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REQ-059`                   | passed (scratch build) | The key went only to the app's loopback route, no response echoed it, and revoking it failed closed. The profile's keychain services are `com.adea.desktop*.livecert`. A signed build is still needed.   |
| `A12`                       | failed                 | "Open in Dev" on a completed turn shows "This session could not be read right now." (adea#5).                                                                                                            |
| `A16`                       | partial                | A pi-host SIGKILL mid-turn restarted it in 1.7 s and typed the turn "Unknown" with nothing resent, but the execution stayed `running` with an open $5 reservation (adea#30, control-plane#14).           |
| `REQ-135`, `REQ-136`, `A25` | partial                | axe-core (WCAG 2.0/2.1 A and AA, 2.2 AA) found 0 violations on six surfaces through the loopback origin. Keyboard, screen reader, zoom and reduced motion were not run, and the native window was black. |
| `A32`                       | partial                | Direct lead, BYO revoke, crash recovery, duplicate submit and the Plugins › Skills lifecycle worked; lead cancel and Open in Dev did not.                                                                |

Not run: REQ-134, REQ-153, REQ-174, A03, A19, A20, A22, A24, A29 (they need a second client, a
restart with a pending approval, a signed-in native subscription, a deployment or a pi-host
upgrade).

The run also found that a fresh clone fails `shell:build` on `packages/workspace-nav` (TS2322 in
`nav-row-menu.tsx`), and that the isolated profile read the real install's harness sign-ins and the
shell contacted hosts at startup ([adea#30](https://gitlab.com/adea-ai/ade/adea/-/work_items/30)).

## Status on GitLab main, 2026-11-27

Checked against `main` `f6df514c6ac4611d413a6541cd7faea5c45d0002`. The manifest pin is still
`2de0a369…` and no status moves: this section records which fixes for the 2026-11-25 failures are
now merged, which repository gaps gained tests, and the exact runs that are left.

### Fixes for the 2026-11-25 failures, now on main

| Failed step or id    | Fix                                                                                                                                                                                                                                                                                                                                                                | Still needed                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `child-cancel`, A16  | control-plane [!153](https://gitlab.com/adea-ai/ade/control-plane/-/merge_requests/153): pi-host's lead settlement ends a stopped lead `cancelled` and a crashed one `timed_out` once its deadline passes, ends the execution, and releases the reservation except the aborted request's own hold.                                                                 | The live step on a signed daily.    |
| `cap-and-alert`      | control-plane [!154](https://gitlab.com/adea-ai/ade/control-plane/-/merge_requests/154) raises the alert first, then refuses with `PI_LEAD_SPEND_CAP_REACHED` (409); adea [!548](https://gitlab.com/adea-ai/ade/adea/-/merge_requests/548) records `SPEND_CAP_REACHED` and shows "Spend limit reached" with "Nothing ran. This computer’s spend limit is reached." | The live step on a signed daily.    |
| A12 (Open in Dev)    | adea [!548](https://gitlab.com/adea-ai/ade/adea/-/merge_requests/548): a dispatched lead turn opens `pi-lead:<dispatchId>` in Dev, not its engine session.                                                                                                                                                                                                         | The packaged row on a signed daily. |
| pi-host in the build | `apps/desktop/shell/src/pi-device/pi-host-pin.json` pins `workspace-v10.1.6` (sha256 `a5ba7ebf…9bba38`), which carries both control-plane fixes. The 2026-11-25 run used `workspace-v9.6.1`.                                                                                                                                                                       | None.                               |
| Native window black  | adea#14 owns it; the renderer MRs (adea !531, !532) are open.                                                                                                                                                                                                                                                                                                      | Merge, then the packaged rows.      |

### Repository gaps closed by new tests

Both are hermetic unit tests next to the tests they extend. They become manifest evidence only
with receipts at the next re-pin.

| Id        | Test                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `REQ-131` | `packages/workspace-ui/tests/unit/composer-reconnect-draft.test.tsx`: "an unsent draft stays in the composer across a reconnect and is never sent by it" and "a message refused while offline waits through the reconnect and is retried only on send, with its key". The connection notice and the composer render together, as in `ConversationSurface`, through two drops and returns.                  |
| `A30`     | `packages/db/tests/unit/migration-snapshot-comparator.test.ts`, "link preservation across a migration (A30)": preserved thread, attachment, artifact and published-message links compare identical; a re-pointed link is a remap naming the link (`threadRootMessageId`, `messageId`, `artifactId`, `publishedMessageId`); a dropped link is a remap, and a link whose record is gone is a missing record. |

The other `repo-evidence` gaps needed an owner decision or a control-plane mapping, not an Adea
test (decided and mapped on 2026-11-29; see
[Owner rulings and control-plane mapping](#owner-rulings-and-control-plane-mapping-2026-11-29)): A05 (dispatch is to the lead, never by name), A13, A37, A38 and REQ-108 (the
evidence is in control-plane, which this manifest does not map), A35 (whether workspace deletion
gated on verified cleanup is "deletion of a non-Home lead failing closed") and REQ-177 (owner
acceptance of [m18-restoration-limits.md](m18-restoration-limits.md)).

### The next re-pin

A candidate envelope counts only if its `sources` equal the pinned SHA, so the next re-pin goes to
the exact source of the signed daily the live run uses, not to an arbitrary `main`. At that commit,
regenerate every receipt with its recorded command (the 21 DB-backed suites need the disposable
database described in [Reproduction](#reproduction)), add receipts for the two tests above, and
commit the candidate envelopes from the run.

### Runs left

On the next signed macOS arm64 daily after `v0.143.1`, once the manifest is re-pinned at its source
(see [Which build the candidate runs use](#which-build-the-candidate-runs-use)), isolated profile on
the owner's Mac (`ADEA_PROFILE`, its own `ADEA_DATA_DIR`, `ADEA_SHELL_PORT=4791`, OpenCode Go
`mimo-v2.6-flash`):

1. `lead-turn`: blocked before a key, one completed turn after it, a double Start making one
   execution, revoke then "Setup blocked · Nothing ran". Also a forced provider failure keeping the
   draft, transcript and receipts (REQ-133) and one lead-management call with its confirmation (A33).
2. `child-session`: two children admitted while the person keeps typing and while a lead question
   waits (A08, A15), each result published once.
3. `child-cancel`: cancel one running child (expect `cancelled`), then Stop the lead while another
   child runs. Expect the lead to end `cancelled` while that child completes and keeps its result,
   the lead execution ended, and the $5 reservation released (REQ-132, A17, A18). Then retry the
   lead and check no late event from the old attempt lands (A18).
4. `cap-and-alert`: `ADEA_TEST_SPEND_CAP_USD=0.0055` and `ADEA_TEST_SPEND_ALERT_USD=0.005`. Expect
   the alert, then "Spend limit reached" with nothing run, including with two children running
   (REQ-118, REQ-119, REQ-150, REQ-151, A26, A40).
5. `relay-approval`: approve a member session from a second device (a browser on another machine is
   enough), then read history from it (A23, A36).
6. Packaged rows: `bun run test:packaged:vault` on the signed build (REQ-059); Open in Dev on a
   completed turn (A12); pi-host SIGKILL mid-turn, expecting the execution to end and the
   reservation to release (A16); two tabs plus a throttled client and a reconnect (REQ-134, A24);
   keyboard traversal, VoiceOver, 200% zoom and reduced motion in the native window (REQ-135,
   REQ-136, A25); a restart with a tool approval pending (A19); a kill after an external write and
   before its receipt (A20); a private and a group chat with the same persona (A03); an upgrade from
   the previous daily with pinned work open (A29); the full workflow pass (A32).
7. Needs more than the Mac: a signed-in native subscription with quota exhaustion and an auth-mode
   change (A22); device-side Pi instrumentation (REQ-153); a migration report over real before and
   after data (REQ-174).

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

Superseded by [Repo-gap outcomes, 2026-11-20](#repo-gap-outcomes-2026-11-20); kept as the record of
that day.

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

- (2026-10-31, no longer true at `2de0a369`) Only OpenAI keys went to the local pi-host; other
  providers took the cloud connection path. The gap was dropped from REQ-059 and A39 on 2026-11-20.
- The cap is configured here and enforced in control-plane. No repository test here proves
  enforcement.
- (2026-10-31) `REQ-177` had no repository record of restoration limits; it now has
  [m18-restoration-limits.md](m18-restoration-limits.md).
- Fence and rollback suites (`lead-turn-rollback`, `lead-turn-historical`) still exist at the pin,
  so A31, REQ-154 and REQ-176 keep repository evidence. They are DB-backed and have receipts from a
  disposable database since 2026-11-09.
- Two titles cited by the old map no longer exist (`lead-product-reader` and `model-connections`
  were rewritten for the relay). Their ids now cite the current titles.

## DB-backed suites

These were cited as source text until 2026-11-09; all of them have receipts now, and 2026-11-20
added `packages/db/tests/integration/{group-agent-candidates,group-channels,lead-turn-product,migration-snapshot-domains}.test.ts`
and `apps/web/test/integration/vps-provider-key-canary.test.ts`. Each receipt needs a disposable database (see
[docs/plans/m18-evidence-manifest.md](../plans/m18-evidence-manifest.md)), then
`bun test --conditions=react-server --timeout 120000 <file> --reporter=junit --reporter-outfile=junit.xml`:
`apps/web/test/integration/{artifact-reference-routes,group-channel-routes,group-turn-authority-journey,portable-export-authenticated-path,protected-home-lifecycle}.test.ts`
and
`packages/db/tests/integration/{artifact-reference-service,blank-workspace-isolation,conversations,lead-child-publications,lead-setup-blocked-independence,lead-turn-historical,lead-turn-rollback,lead-turns-recent,migration-snapshot-capture,portable-export-sealed-residency,workspace-leads}.test.ts`.

## Reproduction

```sh
bun install --frozen-lockfile
# workspace packages resolve their built exports in tests
for p in types state auth api-client data db ui audio spatial workspace-nav app-core dev-view workspace-ui; do (cd packages/$p && bun run build); done
# each receipt's own command, from docs/plans/m18-evidence-runs/*.execution.json
node scripts/evidence/evidence-manifest.mjs
node scripts/evidence/evidence-manifest.mjs --json
bun test scripts/evidence/evidence-manifest.test.ts
```

Receipts for `packages/data`, `packages/dev-view` and `packages/db` integration files, and some `packages/workspace-ui` files, were run from their package
directory with the package's own test flags; the command in each receipt says so.

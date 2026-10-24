# Chat reuse and regression evidence for #1173 (2026-10-24)

Tracks [#1173](https://github.com/adea-ai/adea/issues/1173) (M14.02), the
2026-10-15 "Chat foundation reuse and preservation" clarification and its second
checkbox: record component reuse and regression evidence for streaming, drafts,
reconnection and distinct lead-stop and job-cancel behavior, without changing
canonical ownership.

This is a mapping of requirements to behavior that already exists on `main` and to
the tests that pin it. It adds no behavior and no test, apart from the optional `ChatView` `onJobCancel`
passthrough and its test described in the gap section. It is **not** evidence that
the real lead-to-child journey works end to end, and it is not packaged, native or
soak certification (that stays with #536, #42 and #130). Where a requirement has no
host producer yet, that is stated in the gap section instead of being counted.

Base: `main` at `dcd663522f2e552a59277e246d84065ef50ffd66`.

## Foundation that was inspected

- The shared chat foundation is merged: [adea-ai/ui#416](https://github.com/adea-ai/ui/pull/416)
  (`678192b`) and [adea-ai/adea#1385](https://github.com/adea-ai/adea/pull/1385)
  (`b23ddb1`), as recorded in the 2026-10-18 reconciliation on
  [#1383](https://github.com/adea-ai/adea/issues/1383). `main` pins `@adea-ai/ui` 0.146.7
  (`package.json`). #1383 itself is still open.
- The Adea composition is thin adapters over that foundation:
  `packages/dev-view/src/chat/chat-view.tsx` (frame, composer, handoff section),
  `chat-transcript.tsx`, `handoff-controls.tsx`, and the models under
  `packages/dev-view/src/chat/model/` (`turns.ts`, `handoff.ts`,
  `handoff-observation.ts`). The canvas itself is described in
  `docs/evidence/chat-canvas-2026-10-15.md`, which this file does not repeat.
- No parallel transcript, composer, canvas shell, session store or execution
  authority exists in the files above. The handoff section is a pure view over the
  conversation plus host-supplied facts.

## Requirement, behavior and test map

The requirement column quotes #1173 (acceptance bullets and the 2026-10-15 checklist);
the REQ numbers #1173 lists (005, 032, 080, 081, 084, 090, 091, 095, 104, 105, 131, 132, 134) are not re-derived here. Test files are under `packages/dev-view/tests/` unless a
path is given. Counts are the tests in the file at the base above.

### Distinct lead-stop and job-cancel controls

Requirement: "Expose durable receipt/queued/error/approval states and distinct
lead-stop/job-cancel controls"; "no implicit lead control or status-read inference".

Behavior on `main`:

- Lead stop, session stop and job cancel are three separate control states in
  `handoff.ts` (`lead_stop`, `session_stop`, `job_cancel`) with separate handlers in
  `handoff-controls.tsx` (`onLeadStop`, `onSessionStop`, `onJobCancel`). A job is
  cancellable only when the coordination binding is established, the job's own
  observation binds to the same session, task, generation, intent and attempt, the job
  is still cancellable, and the host supplied a cancel path
  (`deriveChildJobRows`, `handoff-observation.ts`). A pending cancel stays pending and
  cannot be requested twice.
- Lead stop never cancels a job, and a job cancel never stops the lead.

Tests:

- `chat-handoff-model.test.ts` (46): "an observed live turn coordinates and authorizes
  lead-stop, never session-stop"; "a turn that cannot cancel blocks lead-stop without
  touching session-stop"; "job and descendant rows fail closed with the integration gap
  in every mode"; "every unavailable control names its reason and remedy"; the action
  machine ("a second start while busy is ignored: no double-submit").
- `chat-handoff-observation.test.ts` (27): "a bound job with a wired cancel path is
  cancellable, separately from the lead"; "without the control-plane cancel path every
  job control explains why"; "nothing is cancellable before coordination binds"; "a job
  observed under another attempt is never cancellable here"; "a pending cancel stays
  pending and cannot be requested twice"; "a supplied coordination mode and a job-level
  observation do not enable job or descendant cancel without the lead targetObservation".
- `chat-handoff-supplier.test.ts` (24), the same two rules through the supplier
  ("an absent lead observation cannot enable jobs, even when the coordination mode is
  forced", with a positive control).
- `chat-handoff-authority.test.ts` (8) and `chat-handoff-child-evidence.test.ts` (11):
  session authority fails closed on phantom, foreign, ended or stale-generation sessions;
  child evidence is "not connected" rather than "no children", and stop requests are
  claims, not results.
- `packages/workspace-ui/tests/unit/handoff-controls.test.tsx` (4), on the rendered
  controls: "cancels the job that was clicked and nothing else"; "stopping the lead never
  cancels a job"; "a job the model does not authorize cannot be cancelled"; "without a
  handler no job control is offered as available".
- `apps/web/e2e/direct-session-handoff.spec.ts` (38, Playwright, not run for this
  document): "an effect-shaped live turn stays unavailable; stops stay distinct" asserts
  the session run was cancelled once, the lead was never cancelled and the unsent draft
  survived.
- Web host derivation, `apps/web/test/`: `lead-handoff-supply`, `lead-child-observations`,
  `lead-handoff-poll`, `lead-child-supply`, `lead-child-reconcile` (49 tests across the
  five files).

### Streaming

Requirement: "Record component reuse and regression evidence for streaming".

Behavior: deltas of one run and generation join into one block; a streamed message and
its final message are one turn; a growing reply keeps its node, selection and focus; the
reader's scroll intent is kept; a spinner appears only from the host lifecycle.

Tests: `chat-turns.test.ts` (93), including "consecutive deltas of one run join into one
block with their whitespace intact", "deltas without a harness run identity do not merge
under a guess" and the split-secret redaction cases; `chat-surface.test.ts` (10);
`apps/web/e2e/chat-canvas.spec.ts` (67, Playwright, not run for this document), including
"follows the stream at the bottom and leaves a reader who scrolled up alone", "a reply
keeps its nodes, selection, focus and fold when its prompt is evicted", "a code fence
grows in place: partial then complete, same node", "Stop cancels exactly once and the
cancelled run says so" and "a last word of 'streaming' does not spin once the session has
stopped".

### Drafts

Requirement: "preserve ... drafts"; "no implicit lead control" must not discard unsent
work.

Behavior: a send captures its content before awaiting delivery; the canonical draft is
cleared only after successful delivery when session, generation and revisions still
match; a failed delivery leaves it intact; Dev and Chat switching keeps the draft.

Tests: `chat-draft.test.ts` (8), e.g. "captures prompt content before awaiting delivery
and preserves a newer edit", "clears only after successful delivery when session,
generation and revisions still match", "leaves the canonical draft intact when delivery
fails"; `chat-conversation-model.test.ts` (43), "Dev↔Chat repeated switching preserves
the canonical session, draft, sequence, and scrollback" and "allocates unique paste IDs
for the current generation and preserves blocks across resume";
`chat-handoff-model.test.ts` "offline disables controls without silent fallback and
preserves the draft" and "return-to-user preserves the unsent draft".

### Reconnection

Requirement: "reconnection" in the reuse checklist.

Behavior: every close frame, error frame and transport close is recorded; the chat leaves
"Live", says Disconnected and reconnects, without the rejected `newestSequence` when the
cursor was refused (`docs/evidence/chat-canvas-2026-10-15.md`, "A stream that ends is
not live").

Tests: `chat-stream-close.test.ts` (5): "only an incompatible close, or a close after a
cursor error, says the cursor was refused"; "a stale generation close still marks the
generation stale and records the close"; "a close frame reaches the subscriber"; "a socket
that drops without a close frame is reported as ended". `apps/web/e2e/chat-continuity.spec.ts`
covers workspace channel reads ("offline reads fail in-browser while reconnect replays
fresh"), not the Dev/Chat runtime stream, and is listed only to avoid being counted twice.

### Not claimed

"Connect canonical durable receipt/queued/error/approval and child-result states to the
foundation's existing transcript/composer surfaces; fixture rendering alone does not
prove the real lead-to-child journey" is **not** evidenced here. The tests above prove
the model and the surface with fixtures and scripted hosts. Item 6 of the follow-up
stays blocked on #1383.

## Gap: job cancel has no host path

Verified read-only on `main` at the base above.

- The contract the model names for durable job cancel is the control-plane cancel-intent
  contract, [control-plane#935](https://github.com/adea-ai/control-plane/issues/935)
  (`handoff-observation.ts`, `handoff.ts`). #935 is open with no linked pull request, and
  `handoff.ts` states descendant cancel is "not yet in dev-runtime operations".
- `packages/types` has no job-cancel operation. The only cancel operation is
  `dev.session.cancelHarness`, which cancels one harness run by id. Nothing on `main`
  states that a child job is a harness run, and it carries no attempt or generation
  cancel intent and no pending-until-confirmed state, so it is not used as the job-cancel
  path here.
- At the base above, only `DirectSessionHandoffControls` (`handoff-controls.tsx`) accepted
  `onJobCancel`. `HandoffLiveSection` and `ChatView` (`chat-view.tsx`) neither declared nor
  forwarded it, so a host could not supply a job-cancel handler through `ChatView`. This
  branch newly adds an optional, host-supplied `onJobCancel` to both `ChatView` and
  `HandoffLiveSection`, forwarded unchanged to `DirectSessionHandoffControls`, pinned by
  `packages/workspace-ui/tests/unit/chat-view-job-cancel.test.tsx` (forwarding, absence,
  lead-stop separation, model authorization still decides). It is a passthrough only: it
  invents no `childJobs` API and does not map a job onto `dev.session.cancelHarness`.
- No host supplies `childJobs` or `jobCancelWired`. With no child jobs the
  `job_cancel` control is blocked with "Unavailable: durable job cancellation requires
  the Control Plane J2 contract (control-plane issue 935), not yet in dev-runtime
  operations."

Consequence: in every production host today job cancel is unavailable, with the reason
and remedy in words, and lead stop is the only cancel the lead surface offers. That is
the intended fail-closed state, pinned by the tests above. Wiring `onJobCancel` needs
the #935 operation first; the `ChatView` passthrough adds no capability by itself, so
durable job cancel is **not** complete.

## Receipts

Run on 2026-10-24, local Bun 1.4.2 (the repository declares Bun 1.4.4 and Node 24.21.0;
hosted CI is the qualifying run). Package `dist` output was built locally because the
workspace tests import it. Two source states are involved:

- Baseline rows (dev-view, `handoff-controls`, apps/web) ran on a checkout of `main` at
  `dcd663522f2e552a59277e246d84065ef50ffd66` with only this document added, before the
  passthrough existed. They describe behavior on the base.
- Branch rows (`chat-view-job-cancel`) require the passthrough. The first run was on the
  working tree before it was committed; the branch tests were then re-run on a clean
  checkout of the branch source at `fc45bb24d5653fde70815ab8e08095cd1286c3b9` (the
  full dev-view suite, 1285 pass, 0 fail, and `chat-view-job-cancel` plus
  `handoff-controls`, 8 pass, 0 fail). The apps/web and Playwright rows were not re-run on
  the branch.

| Command (from the package directory)                                                                                                                                                                                                                                                                                                                                          | Result           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `packages/dev-view`: `bun test tests/chat-draft.test.ts tests/chat-stream-close.test.ts tests/chat-handoff-model.test.ts tests/chat-handoff-observation.test.ts tests/chat-handoff-child-evidence.test.ts tests/chat-handoff-authority.test.ts tests/chat-handoff-supplier.test.ts tests/chat-conversation-model.test.ts tests/chat-turns.test.ts tests/chat-surface.test.ts` | 305 pass, 0 fail |
| `packages/workspace-ui`: `bun test --conditions=browser --preload ../../scripts/test-solid-transform.ts tests/unit/handoff-controls.test.tsx`                                                                                                                                                                                                                                 | 4 pass, 0 fail   |
| `packages/workspace-ui`: `bun test --conditions=browser --preload ../../scripts/test-solid-transform.ts tests/unit/chat-view-job-cancel.test.tsx`                                                                                                                                                                                                                             | 4 pass, 0 fail   |
| `apps/web`: `bun test --conditions=browser --preload ../../scripts/test-solid-transform.ts test/lead-handoff-supply.test.ts test/lead-child-observations.test.ts test/lead-handoff-poll.test.ts test/lead-child-supply.test.ts test/lead-child-reconcile.test.ts`                                                                                                             | 49 pass, 0 fail  |

The Playwright specs named above were not executed for this document; they are cited by
title only.

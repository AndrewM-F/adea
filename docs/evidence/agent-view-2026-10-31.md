# Agent view qualification — 2026-10-31

Scope: adea #1383 (M22.00, the Pi-first Agent view) and #1824 (the Threads sidebar). This
record follows `chat-canvas-2026-10-15.md`, which still holds the 21-pattern coverage matrix
and the producer-contract table (#1386–#1396). It does not repeat them.

GitHub Actions has been unavailable for this account since 2026-10-31 14:40Z, so the checks
below ran locally on the exact commits named. Offline CI evidence lives under
`/mnt/project-files/adea/offline-ci/adea/<sha>/`.

## What shipped

| Area                                                                                                                                                       | Where                                   | Landed on main  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | --------------- |
| Chat view renamed Agent view (`?view=agent`), conversations-only left sidebar, Octy first                                                                  | #1815                                   | yes             |
| Threads right sidebar: newest lead turn, its child jobs with cancel, earlier turns newest first, open state per device                                     | #1815, #1854 line (`e2f743b6`)          | yes, `5e611d0e` |
| Lead turn live progress, question answering (eligible only, 16,384-character limit, answered and expired states)                                           | #1854 line                              | yes, `5e611d0e` |
| Newest-first transcript with older-history paging through `MessageScroller`                                                                                | wip-paging2 (`14ced187`)                | yes, `5e611d0e` |
| Relay approval cards in Threads for another of the person's machines, their own browser or phone, and a member, plus a count on a closed Threads toggle    | `a6df1d73`                              | yes, `f82e6ff0` |
| Browser history-access notice: while the main machine has not approved this browser, Threads says so above every thread and links to Workspace connections | `claude/agent-view-qual`                | queued          |
| Dev view session Terminal/Chat toggle                                                                                                                      | #1815                                   | yes             |
| Machine picker at the top of Threads, and the chosen machine's offline or unavailable line above the Octy composer (#186, #187)                            | `claude/machine-picker2`, on `093d9c09` | queued          |

The desktop side of relay approvals (`services.relayApprovals`, the shell queue and commands) is
the Pi thread's bundle `bb5c5b1b`, which supersedes draft #1871. Until it lands, the cards never
appear on the desktop, because nothing supplies the service there.

## Qualification checklist against #1383

| #1383 item                                                                                  | Evidence                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Streaming, history and scroll stability                                                     | `chat-canvas.spec.ts`: "follows the stream at the bottom and leaves a reader who scrolled up alone", "a reply keeps its nodes … when its prompt is evicted", "a code fence grows in place"; `chat-view.spec.ts`: "keeps earlier transcript rows mounted while a streamed event appends", "restores an earlier reading position …" |
| Cancellation                                                                                | `chat-canvas.spec.ts`: "Stop cancels exactly once …", "a cancelled session is a note, not a failure …"; `lead-turn-controls.spec.ts`                                                                                                                                                                                              |
| Reconnect                                                                                   | `chat-continuity.spec.ts`: "offline reads fail in-browser while reconnect replays fresh", "the workspace event stream resumes from a cursor without gaps"; `chat-view.spec.ts`: "surfaces a transcript sequence gap and offers the reconnect recovery affordance"                                                                 |
| Approvals and questionnaires                                                                | `chat-canvas.spec.ts` approval and question tests; `chat-view.spec.ts`: "gates the composer and renders approval and question resolution …"; workspace-ui unit `lead-turn-transcript`, `approval-requests`                                                                                                                        |
| Session isolation                                                                           | `chat-continuity.spec.ts`: "a channel never shows another channel's messages"; `chat-view.spec.ts` A-to-B-to-A fencing tests                                                                                                                                                                                                      |
| Exact copy, blank lines, partial code, unknown language, large output, ANSI, untrusted text | `chat-canvas.spec.ts` copy, hostile-text, redaction, unknown-language, bounded-output tests; dev-view unit `terminal-style` (ANSI)                                                                                                                                                                                                |
| Keyboard, screen reader, touch, reduced motion, light and dark, narrow window               | `conventional-workspace.spec.ts` "an open direct conversation in Agent view" (axe in light and dark, keyboard order with the Threads toggle, 320px, reduced motion) and the 200% root-size sidebar test; `chat-canvas.spec.ts` keyboard, 200% zoom and reduced-motion tests                                                       |
| Threads with real lead turns                                                                | `conventional-workspace.spec.ts` "Threads in Agent view lists the conversation's lead turns" (new): lead state, earlier turns newest first, Open in Dev, a failed read with Retry, the empty state                                                                                                                                |
| Bundle and rendering budgets                                                                | `node apps/web/start/check-client.mjs` on `claude/agent-view-qual`: 3,508,360 raw / 1,083,217 gzip / 171 files against the 3,572,000 / 1,102,848 / 176 budget; the startup set holds no relay module. Plain output loads no highlighter.                                                                                          |

## Local results on `claude/agent-view-qual` (base `b9bceb55`)

- `bun run typecheck` and `bun run lint` (oxlint and knip) pass.
- `packages/workspace-ui`: 606 tests pass. `packages/dev-view`: 1,314 tests pass (on `a6df1d73`).
- An intermittent empty message body in the Agent view browser tests came from `68e258a4`. `b10ab0b4` installs the content key straight after approval, and `834d07dd` (queued) lets a row that was listed before the key arrived show its opened text. With `b10ab0b4` the Threads and "open direct conversation in Agent view" tests passed 8 of 8 here; the remaining cold-start race is covered by the encryption thread's new e2e.

## Still open

- Suggestion has a producer since 2026-11-10: the commands the harness advertises. The matrix now
  reads 10 live, 11 fixture-only, 0 blocked (`ai-elements-coverage.md`).
- Attachments are stored on the device and, since 2026-11-10, delivered to the assistant as text with the next message (#1392; see `docs/specs/dev-runtime.md`, Delivery with a message).
- Packaged, soak and cross-product certification stay with adea#33 (formerly #536), #30 (formerly
  #42) and #15 (formerly #130).
- Green protected CI on exact heads: done on GitLab main `a5751675`, pipeline 3046792173. GitHub
  Actions is retired.

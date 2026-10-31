# AI Elements coverage matrix (#1383)

Tracks [#1383](https://github.com/adea-ai/adea/issues/1383) "Full AI Elements
coverage". One row per pattern of the October 2026 shadcn suite, measured on base
`8897140` plus the Model Selector change published with this file. It accompanies
`docs/evidence/chat-canvas-2026-10-15.md` (what the canvas draws and why) and keeps the
rules of `docs/evidence/donor-ui-runtime-event-boundary.md`: a fixture proves the
canvas, never the producer.

Every cell was checked with `grep` against this tree; the commands are at the end.
Shared components are `@adea-ai/ui` 0.149.0 (`node_modules/@adea-ai/ui/src/components/`,
shortened to `ui/` below). Adea consumers are under `packages/dev-view/src/chat/`.

## How the producer column is read

- **live**: production code appends the event kind (or serves the operation) the
  pattern consumes, and the mounted entry point (`apps/web/src/components/dev-session-chat.tsx:455`,
  the only production `<ChatView>`) passes what the pattern needs.
- **fixture-only**: the host event log admits and validates the kind
  (`apps/desktop/shell/src/dev-runtime/harness/events.ts`), but no production code
  appends it. The only production appenders in `apps/desktop/shell/src/dev-runtime`
  are `harness/register.ts` (session and run lifecycle, `capability.degraded`,
  `turn.user_input`), `harness/follow-up-register.ts` (`queue.updated`),
  `harness/checkpoints.ts` (restore journal) and `attachments/store.ts` (attachment
  outbox). The drawing is demonstrated only by the visual fixture
  (`/?view=agent&chatE2e=visual&chatState=<state>`) and its specs.
- **blocked**: the mounted entry point cannot draw it even from a fixture-shaped
  event, because a host input or producer does not exist.

## Matrix

| Group        | Pattern          | Shared component and file                                               | Adea consumer (file:line)                                     | Demo / fixture (visual state, or spec test)                                                                                                                                 | Live producer                                                                                                                                                                                                                                               |
| ------------ | ---------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversation | Chat             | `Chat`, `ui/composites/chat/chat.tsx`                                   | `chat-view.tsx:462`                                           | `empty`, `conversation`; chat-canvas.spec "the empty state invites a first message and shows no activity"                                                                   | **live**: mounted at `dev-session-chat.tsx:455`; lifecycle from `register.ts` (`session.created`, `register.ts:1906`)                                                                                                                                       |
| Conversation | Message          | `Message`, `MessageText`, `ui/ui/message/message.tsx`                   | `chat-transcript.tsx:452`, `:467`                             | `rich`; chat-canvas.spec "each turn is an article labelled by speaker"                                                                                                      | **live** for the person's turns (`turn.user_input`, `register.ts:643`, `:707`). Assistant turns are fixture-only: no production appender of `turn.assistant_delta` / `turn.assistant_message`                                                               |
| Conversation | Prompt Input     | `AtomicChatComposer`, `ui/conversation/atomic/chat-composer.tsx`        | `chat-composer.tsx:390`                                       | `conversation`; chat-view.spec "ChatView without a decision contract hides CP selection and keeps ordinary send available"                                                  | **live**: send/steer/stop through the mounted model; attachments through `dev.session.attachmentUpload` (`attachments/register.ts:36`), stored on this device only (#1392)                                                                                  |
| Conversation | Suggestion       | `Suggestions`, `Suggestion`, `ui/composites/suggestion/suggestion.tsx`  | none (not rendered)                                           | none                                                                                                                                                                        | **blocked: unavailable, no producer.** No runtime event kind, host operation or host prop carries prompt suggestions; nothing is drawn rather than a fake                                                                                                   |
| Activity     | Chain of Thought | `ChainOfThought`, `ui/composites/chain-of-thought/chain-of-thought.tsx` | `chat-transcript.tsx:683`                                     | `grounded`, `grounded-stream`; chat-canvas.spec "reasoning and method snapshots update one node in place and settle"                                                        | **fixture-only**: missing `turn.method_step_summary` appender (#1388)                                                                                                                                                                                       |
| Activity     | Reasoning        | `Reasoning`, `ui/composites/reasoning/reasoning.tsx`                    | `chat-transcript.tsx:644`                                     | `grounded-stream`; chat-canvas.spec "reduced motion: a streaming reasoning line has no animation"                                                                           | **fixture-only**: missing `turn.reasoning_summary` appender (#1388)                                                                                                                                                                                         |
| Activity     | Tool             | `Tool`, `ui/composites/tool/tool.tsx`                                   | `chat-calls.tsx:136`                                          | `calls`; chat-canvas.spec "calls the producer identified are drawn inside the call that parented them"                                                                      | **fixture-only**: missing versioned `tool.*` call appender (#1387)                                                                                                                                                                                          |
| Activity     | Subagent         | `Subagent`, `ui/composites/subagent/subagent.tsx`                       | `chat-calls.tsx:153`                                          | `results-edge`; chat-canvas.spec "a subagent keeps its input, its references and the redaction of a private path"                                                           | **fixture-only**: missing `subagent.observed` appender (#1387)                                                                                                                                                                                              |
| Activity     | Task             | `TaskItemList`, `TaskItemRow`, `ui/composites/task/task.tsx`            | `chat-results.tsx:428`                                        | `results`; chat-canvas.spec "terminal output, a test run with its stack, files, a plan and a task are drawn as such"                                                        | **fixture-only**: missing `task.observed` appender (#1394)                                                                                                                                                                                                  |
| Activity     | Plan             | `Plan`, `ui/composites/plan/plan.tsx`                                   | `chat-results.tsx:392`                                        | `results`, `results-edge`; chat-canvas.spec "a failed plan with an incomplete list does not imply completion"                                                               | **fixture-only**: missing `plan.observed` appender (#1394)                                                                                                                                                                                                  |
| Activity     | Queue            | `QueueFollowUps`, `ui/composites/queue/queue.tsx`                       | `chat-follow-ups.tsx:79`                                      | `conversation&chatQueue=busy`; chat-view.spec "queues a message while the agent is busy and lets the person withdraw it"                                                    | **live**: `dev.session.followUps` served and `queue.updated` appended by `follow-up-register.ts:113` (#1393)                                                                                                                                                |
| Results      | Terminal         | `Terminal`, `ui/composites/terminal/terminal.tsx`                       | `chat-results.tsx:150`                                        | `results`, `ansi`; chat-canvas.spec "ANSI-coloured terminal output is readable text with no escape bytes and no markup"                                                     | **fixture-only**: missing `terminal.output` appender (the terminal sidecar streams to the Terminal pane, not the event log) (#1394)                                                                                                                         |
| Results      | Stack Trace      | `StackTrace`, `ui/composites/stack-trace/stack-trace.tsx`               | `chat-results.tsx:102`                                        | `results`; chat-canvas.spec "terminal output, a test run with its stack, files, a plan and a task are drawn as such"                                                        | **fixture-only**: missing `failure.observed` appender (#1394)                                                                                                                                                                                               |
| Results      | Test Results     | `TestResults`, `ui/composites/test-results/test-results.tsx`            | `chat-results.tsx:257`                                        | `results-edge`; chat-canvas.spec "a suite keeps its reported status and nothing claims work is under way once stopped"                                                      | **fixture-only**: missing `test_run.observed` appender (#1394)                                                                                                                                                                                              |
| Results      | File Tree        | `FileTree`, `ui/composites/file-tree/file-tree.tsx`                     | `chat-results.tsx:314`                                        | `results-edge`; chat-canvas.spec "changed files with no totals claim neither a total nor zero lines"                                                                        | **fixture-only**: missing `files.changed` appender (#1394)                                                                                                                                                                                                  |
| Grounding    | Sources          | `Sources`, `ui/composites/sources/sources.tsx`                          | `chat-transcript.tsx:875`                                     | `grounded`; chat-canvas.spec "a cited answer lists its sources and marks only prose, never code"                                                                            | **fixture-only**: missing `turn.assistant_message` with `references.sources` (#1389)                                                                                                                                                                        |
| Grounding    | Inline Citation  | `messageCitations`, `ui/composites/inline-citation/inline-citation.tsx` | `chat-transcript.tsx:849`                                     | `grounded`; chat-canvas.spec "a citation opens its source and a source link is safe"                                                                                        | **fixture-only**: missing `turn.assistant_message` with `references.citations` (#1389)                                                                                                                                                                      |
| Controls     | Confirmation     | `Confirmation`, `ui/composites/confirmation/confirmation.tsx`           | `chat-approval.tsx:80`                                        | `rich`; chat-canvas.spec "approving by mouse records the exact event and choice", "denying by keyboard records a deny for the same event"                                   | **fixture-only**: `harness/interactions.ts` admits `approval.requested` / `question.requested` but nothing appends them; authorized dispatch stays under #40 (#1395)                                                                                        |
| Controls     | Checkpoint       | `Checkpoint`, `ui/composites/checkpoint/checkpoint.tsx`                 | `chat-results.tsx:475`                                        | `results`; chat-canvas.spec "a checkpoint is only a marker, and the reported context is a trigger that opens its figures"                                                   | **fixture-only**: missing `checkpoint.observed` caller (`checkpoints.ts:367` `observe` has no production caller) and no `checkpointRestoreAdapter` is composed (#1390)                                                                                      |
| Controls     | Context          | `Context`, `ui/composites/context/context.tsx`                          | `chat-composer.tsx:591`                                       | `results-edge`; chat-canvas.spec "context is the named model's, and its cost keeps the exact decimal text"                                                                  | **fixture-only**: missing `usage.observed` appender (the Usage service reports provider rows, not session events) (#1391)                                                                                                                                   |
| Controls     | Model Selector   | `ModelSelector`, `ui/composites/model-selector/model-selector.tsx`      | `chat-composer.tsx:486` (adapter `composer/model-options.ts`) | `apps/web/e2e/helpers/chat-view-decision-harness-app.tsx`; chat-view.spec "Customize model pin uses the searchable ModelSelector with disabled reasons and keyboard choice" | **blocked**: the mounted `ChatView` (`dev-session-chat.tsx:455`) passes no `decisionRequest` / `decisionConsumer` / `customization`, so no model catalogue (`customization.modelOptions`) reaches it; dev-session-chat.spec line 20 asserts it is not wired |

**Summary: 4 live (Chat, Message for the person's turns, Prompt Input, Queue),
15 fixture-only, 2 blocked (Suggestion, Model Selector).** Every pattern is
implemented with a shared `@adea-ai/ui` component except Suggestion, which is
available in `@adea-ai/ui` but deliberately not rendered.

## Model Selector change

The Customize model pin was a `NativeSelect` (`#dev-chat-composer-model`). It is now
the shared `ModelSelector` from `@adea-ai/ui/components/composites/model-selector`; no
new primitive was added. The thin adapter `composer/model-options.ts` maps the
composer's options as given:

- The first row is "Control Plane default" (no pin). The value contract is unchanged:
  `modelId` absent or `''` means unpinned, and choosing that row reports `''`.
- Host options keep their order. A blank id, which would collide with the default
  row, is dropped, and a repeated id keeps its first entry. No model is added.
- `ComposerModelOption` adds optional `provider`, `description` and
  `disabledReason`. A disabled model stays listed with its reason and is never
  reported, either through the component or through the adapter's guard.
- `searchThreshold={0}`: the list is always a searchable `Command` palette in a
  `Popover`. It opens with Enter, filters as you type, takes arrows and Enter, and
  returns focus to the trigger.
- `ChatView` now forwards `customization` to the composer. Agent, Mode, Harness and
  Location stay `NativeSelect`: they are not model choices.

Tests: `packages/dev-view/tests/chat-composer-model-selector.test.ts` covers option
mapping, disabled reasons, the value contract and dedupe. The chat-view.spec test
named in the matrix covers the mounted keyboard path: open, search, Enter, focus
return, a disabled row with its reason that cannot be chosen, the pinned
`explicitPins.model`, and resetting to the default.

## Gaps and follow-ups

- Model Selector needs a host model catalogue and the Control Plane decision
  consumer in `dev-session-chat.tsx`. It also has no effort levels: no host input
  carries them.
- Suggestion needs a prompt-suggestion producer contract. None is tracked yet, so it
  is recorded here as unavailable.
- The fixture-only rows wait on adapter emission under #1386–#1396. The contracts
  are merged; emission is not.

## Verification commands

```sh
# shared components and Adea consumers
ls node_modules/@adea-ai/ui/src/components/composites
grep -nE "<(Chat|Message|AtomicChatComposer|ChainOfThought|Reasoning|Tool|Subagent|TaskItemList|Plan|QueueFollowUps|Terminal|StackTrace|TestResults|FileTree|Sources|Confirmation|Checkpoint|Context|ModelSelector)\b|messageCitations\(" packages/dev-view/src/chat/*.tsx
# the only production ChatView mount, and what it passes
grep -rn "<ChatView\b" apps packages --include=*.tsx | grep -v "e2e\|test\|visual-fixture"
# production appenders of runtime events
grep -rn "events\.append(\|appendEventFact({" apps/desktop/shell/src --include=*.ts | grep -v test
grep -n -A3 "appendEventFact({" apps/desktop/shell/src/dev-runtime/harness/register.ts | grep kind
# no producer of suggestions
grep -rni "suggestion" packages/types/src packages/dev-view/src/chat apps/desktop/shell/src/dev-runtime/harness
```

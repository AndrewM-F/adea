// Chat (Agent view transcript) performance budgets for the Dev Runtime performance lane (#536).
//
// The transcript the Agent view's Threads and Dev's chat draw is computed by one pipeline on the
// main thread: canonical RuntimeEvents are accepted into a bounded window
// (`acceptRuntimeEvent`), projected into rows (`projectTranscriptEvents`) and grouped into turns
// (`buildChatTurns`). These budgets time that pipeline where it runs, on the code that ships:
//
//   - initial graph: a full 1,000-event window (the retention bound), built and projected once,
//     as when a conversation opens. Budget: one long task, 50 ms.
//   - streaming render interaction: on that full window, each streamed delta re-runs accept,
//     project and group, inside a reply that keeps growing for 300 deltas. Budget: p95 within the
//     long-task budget (50 ms), no single delta over 100 ms. The one-frame target (16 ms) is
//     reported beside it and not gated: on 2026-11-07 a full window with a 300-delta reply
//     measured about 18 ms p95 on a 4-core Linux container, most of it in `buildChatTurns`
//     re-redacting the whole delta streak for every delta. On 2026-11-10 the per-fragment
//     redaction and the assistant identity became cached by retained event, and the same run
//     measured about 7 to 8 ms p95. The one-frame target stays reported, not gated.
//   - painted frame (#367): what the Dev chat runs per streamed delta on that full window, accept,
//     project, the incremental fold (`createChatTurnFold`) and the presentation identity. Budget:
//     p95 within one 60 Hz frame (16 ms), and no frame refolding more than two turns (the one the
//     delta reaches and the oldest, which loses an event), a count that does not depend on the
//     machine. On 2026-12-11 the frame measured about 2.5 ms p50 and 5 ms p95 with the whole-window
//     fold and about 2 ms p50 and 4 ms p95 with the incremental one, on a 4-core Linux container;
//     most of what remains is the per-fragment redaction of the streaming reply.
//     The streaming delta budget above keeps timing `buildChatTurns`, the whole-window fold the
//     incremental one must equal.
//
// The browser's own share of a streamed delta (layout and paint) is measured by
// apps/web/e2e/agent-view-streaming-performance.spec.ts, and the route's initial module graph is
// gated by `start:check-bundle` (scripts/build/client-bundle-budgets.ts). These numbers are absolute
// timings: run them on a settled machine, as the files/diff budgets in the same lane say.
import { performance } from 'node:perf_hooks'

import {
  acceptRuntimeEvent,
  createTranscriptAccumulator,
} from '../../packages/dev-view/src/chat/model/transcript.ts'
import { createChatPresentationIdentity } from '../../packages/dev-view/src/chat/model/identity.ts'
import {
  buildChatTurns,
  createChatTurnFold,
  type ChatTurn,
} from '../../packages/dev-view/src/chat/model/turns.ts'
import { projectTranscriptEvents } from '../../packages/dev-view/src/chat/presentation.ts'
import { fixtureEvent } from '../../packages/dev-view/src/chat/visual-fixture-data.ts'
import { judgeChatBudgets } from './chat-performance-verdict.ts'

export * from './chat-performance-verdict.ts'

export const CHAT_WINDOW_EVENTS = 1_000

/** One canonical event of the workload, as the visual fixture builds it. */
type ChatEvent = ReturnType<typeof fixtureEvent>

/** A realistic mix: prompts, tools, a failing run, replies and streamed deltas, in turns of ten. */
export function chatWorkload(events: number = CHAT_WINDOW_EVENTS): ChatEvent[] {
  const out: ChatEvent[] = []
  for (let index = 0; index < events; index += 1) {
    const seq = String(index + 1)
    const turn = Math.floor(index / 10)
    switch (index % 10) {
      case 0:
        out.push(
          fixtureEvent(seq, 'turn.user_input', { text: `Question ${turn}: check the plan.` })
        )
        break
      case 1:
        out.push(fixtureEvent(seq, 'tool.started', { name: 'bash', text: `bun test pkg-${turn}` }))
        break
      case 2:
        out.push(
          fixtureEvent(
            seq,
            turn % 4 === 0 ? 'tool.failed' : 'tool.completed',
            turn % 4 === 0
              ? { name: 'bash', text: `error: expected 1, received 2\n    at test ${turn}` }
              : { name: 'bash', summary: `${turn} tests passed` }
          )
        )
        break
      case 9:
        out.push(
          fixtureEvent(seq, 'turn.assistant_message', {
            text: `Turn ${turn} is done.\n\n\`\`\`ts\nexport const value${turn} = ${turn}\n\`\`\`\n`,
          })
        )
        break
      default:
        out.push(
          fixtureEvent(seq, 'turn.assistant_delta', { text: `Streaming part ${index % 10} ` })
        )
    }
  }
  return out
}

/** The transcript window the measurement accumulates. */
type TranscriptState = ReturnType<typeof createTranscriptAccumulator>

function project(state: TranscriptState) {
  const items = projectTranscriptEvents(state.events, undefined, {
    assistantContextLost: state.assistantContextLost,
  })
  return { items, turns: buildChatTurns(items) }
}

/**
 * Times the pipeline. `now` and the sizes are injectable so the verdict logic can be tested
 * without depending on the machine's speed.
 */
export function measureChatBudgets(
  options: { now?: () => number; windowEvents?: number; deltas?: number } = {}
) {
  const now = options.now ?? (() => performance.now())
  const windowEvents = options.windowEvents ?? CHAT_WINDOW_EVENTS
  const deltas = options.deltas ?? 300
  const workload = chatWorkload(windowEvents)
  const sessionId = workload[0]?.runtimeSessionId ?? 'session'

  // Warm the code paths with one full pass, so the measurement is of warm code, as in an app
  // that has already drawn a conversation, not of the JIT.
  {
    let state = createTranscriptAccumulator({ runtimeSessionId: sessionId, generation: 3 })
    for (const event of workload) state = acceptRuntimeEvent(state, event)
    project(state)
  }

  const initialStarted = now()
  let state = createTranscriptAccumulator({ runtimeSessionId: sessionId, generation: 3 })
  for (const event of workload) state = acceptRuntimeEvent(state, event)
  const initial = project(state)
  const initialMs = now() - initialStarted
  if (state.events.length !== Math.min(windowEvents, CHAT_WINDOW_EVENTS))
    throw new Error(`the chat window held ${state.events.length} events`)
  if (initial.items.length === 0) throw new Error('the chat projection produced no rows')

  const opened = state
  const durations: number[] = []
  let next = windowEvents + 1
  for (let delta = 0; delta < deltas; delta += 1) {
    const event = fixtureEvent(String(next), 'turn.assistant_delta', {
      text: `token ${delta} `,
    })
    next += 1
    const started = now()
    state = acceptRuntimeEvent(state, event)
    project(state)
    durations.push(now() - started)
  }
  if (state.events.length > CHAT_WINDOW_EVENTS)
    throw new Error('the chat window grew past its retention bound while streaming')

  // Painted frames, as the view runs them, over the same stream from the same opened window:
  // one fold and one presentation memory for the whole stream, warmed by the window as it opens.
  state = opened
  next = windowEvents + 1
  const fold = createChatTurnFold()
  const identity = createChatPresentationIdentity()
  const paint = (current: TranscriptState) => {
    const items = projectTranscriptEvents(current.events, undefined, {
      assistantContextLost: current.assistantContextLost,
    })
    const turns = fold.build(items)
    identity.present(turns)
    return turns.turns
  }
  let previousTurns: readonly ChatTurn[] = paint(state)
  const frameDurations: number[] = []
  const refoldedTurns: number[] = []
  for (let delta = 0; delta < deltas; delta += 1) {
    const event = fixtureEvent(String(next), 'turn.assistant_delta', {
      text: `token ${delta} `,
    })
    next += 1
    const started = now()
    state = acceptRuntimeEvent(state, event)
    const turns = paint(state)
    frameDurations.push(now() - started)
    const kept = new Set(previousTurns)
    refoldedTurns.push(turns.filter((turn) => !kept.has(turn)).length)
    previousTurns = turns
  }

  return judgeChatBudgets({
    windowEvents: state.events.length,
    initialRows: initial.items.length,
    initialMs,
    deltaDurationsMs: durations,
    frameDurationsMs: frameDurations,
    refoldedTurns,
  })
}

// The multi-conversation chat soak (#536): several conversations stream at once, for as long as
// the run is given, and memory, disk and descriptors must stay bounded.
//
// What runs is the code that holds a desktop conversation:
//   - the host's durable session event log (`createSessionEventLog`, the file the desktop writes
//     under its data directory, bounded at 1,000 events a session and 5,000 overall);
//   - for each open conversation, a client window fed by the log's live subscription through the
//     transcript accumulator, projected and grouped into turns as the Agent view and Dev chat do.
// Conversations take turns (a prompt, a streamed reply, its final message, a result); every few
// turns one is archived and a new one opens, so subscriptions and windows churn too.
//
// The process is sampled every ADEA_CHAT_SOAK_SAMPLE_MS: heap after a forced collection, resident
// set, the bytes of the data directory, and open descriptors (/proc/self/fd or /dev/fd). The
// verdict (scripts/performance/chat-soak-verdict.ts) requires a flat steady state; a run too short for one
// is inconclusive, never a pass.
//
//   ADEA_CHAT_SOAK_DURATION_MS     wall clock (default 20000; 86400000 for the 24-hour record)
//   ADEA_CHAT_SOAK_CONVERSATIONS   concurrent conversations (default 6)
//   ADEA_CHAT_SOAK_SAMPLE_MS       sampling interval (default: duration / 120, from 250 to 600000)
//   ADEA_CHAT_SOAK_SMALL_BOUNDS=1  hold 600 events (120 a session) instead of the production
//                                  5,000 (1,000), so a short smoke run reaches its steady state;
//                                  the summary names the bounds, and the 24-hour record must not
//                                  set it
//
// The summary is artifacts/dev-runtime/chat-soak-summary.json, with every sample. A short run is
// a smoke test of the harness; only a run with ADEA_CHAT_SOAK_DURATION_MS=86400000 on the
// packaged build's machine is the 24-hour record #536 asks for.
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'

import {
  MAX_EVENTS_PER_SESSION,
  MAX_TOTAL_EVENTS,
  type SessionEventLog,
  createSessionEventLog,
} from '../../apps/desktop/shell/src/dev-runtime/harness/events.ts'
import {
  acceptRuntimeEvent,
  createTranscriptAccumulator,
  type TranscriptAccumulator,
} from '../../packages/dev-view/src/chat/model/transcript.ts'
import { buildChatTurns } from '../../packages/dev-view/src/chat/model/turns.ts'
import { projectTranscriptEvents } from '../../packages/dev-view/src/chat/presentation.ts'
import { writeLaneSummary } from '../dev-runtime/dev-runtime-lane-report.ts'
import { judgeChatSoak } from './chat-soak-verdict.ts'
import type { RuntimeEventKind } from '../../packages/types/src/dev-runtime-envelope.ts'
import { hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'

/** One conversation the soak holds open, with its window and its live subscription. */
interface Conversation {
  runtimeSessionId: string
  harnessRunId: string
  turn: number
  window: TranscriptAccumulator
  unsubscribe: () => void
}

/** One process sample, and the verdict reads these fields by name. */
interface Sample {
  elapsedMs: number
  heapBytes: number
  rssBytes: number
  diskBytes: number
  descriptors: number | null
  retainedEvents: number
  atBound: boolean
}

/** The bounds the event log is opened with. */
interface EventBounds {
  maxTotal: number
  maxPerSession: number
}

/** The verdict the soak's samples were judged by. */
interface SoakVerdict {
  status: string
  problems: string[]
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isFinite(value) || value < min || value > max) {
    console.error(`${name} must be a number from ${min} to ${max}`)
    process.exit(2)
  }
  return value
}

// The default interval stays within the limit too: a 24-hour run divided by 120 is 720 s.
const MAX_SAMPLE_MS = 600_000
const durationMs = envNumber('ADEA_CHAT_SOAK_DURATION_MS', 20_000, 1_000, 86_400_000)
const conversations = envNumber('ADEA_CHAT_SOAK_CONVERSATIONS', 6, 1, 64)
const sampleMs = envNumber(
  'ADEA_CHAT_SOAK_SAMPLE_MS',
  Math.min(MAX_SAMPLE_MS, Math.max(250, Math.floor(durationMs / 120))),
  50,
  MAX_SAMPLE_MS
)
const smallBounds = process.env.ADEA_CHAT_SOAK_SMALL_BOUNDS === '1'
const eventBounds: EventBounds = smallBounds
  ? { maxTotal: 600, maxPerSession: 120 }
  : { maxTotal: MAX_TOTAL_EVENTS, maxPerSession: MAX_EVENTS_PER_SESSION }
const scope = {
  accountId: '00000000-0000-4000-8000-0000000000a1',
  workspaceId: '00000000-0000-4000-8000-0000000000a2',
  runtimeNodeId: '00000000-0000-4000-8000-0000000000a3',
}

function directoryBytes(path: string): number {
  let total = 0
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += directoryBytes(child)
    else if (entry.isFile()) total += statSync(child).size
  }
  return total
}

function openDescriptors(): number | null {
  for (const directory of ['/proc/self/fd', '/dev/fd']) {
    try {
      return readdirSync(directory).length
    } catch {
      // Try the next one; a platform with neither reports null.
    }
  }
  return null
}

/** The message a failed run reports, whether it threw an `Error` or an error-shaped value. */
function failureMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const code = 'code' in error ? String(error.code) : 'error'
    return `${code}: ${String(error.message)}`
  }
  return String(error)
}

/**
 * The soak in its own data directory, which is removed when the soak ends, however it ends.
 * Returns what the closing line reports.
 */
const soakEffect = (startedAt: Date) =>
  Effect.gen(function* () {
    const dataDir = yield* Effect.acquireRelease(
      hostSync(() => mkdtempSync(join(tmpdir(), 'adea-chat-soak-'))),
      (path) => hostSync(() => rmSync(path, { recursive: true, force: true })).pipe(Effect.ignore)
    )
    const log: SessionEventLog = yield* hostSync(() =>
      createSessionEventLog({ dataDir, scope, ...eventBounds })
    )
    let sessionCounter = 0
    let eventsAppended = 0
    let turnsCompleted = 0
    let archived = 0
    let renders = 0

    function sample(elapsedMs: number): Sample {
      Bun.gc(true)
      const memory = process.memoryUsage()
      return {
        elapsedMs: Math.round(elapsedMs),
        heapBytes: memory.heapUsed,
        rssBytes: memory.rss,
        diskBytes: directoryBytes(dataDir),
        descriptors: openDescriptors(),
        retainedEvents: log.events().length,
        atBound: log.events().length >= eventBounds.maxTotal,
      }
    }

    function openConversation(): Conversation {
      sessionCounter += 1
      const runtimeSessionId = `00000000-0000-4000-8000-${String(sessionCounter).padStart(12, '0')}`
      const conversation: Conversation = {
        runtimeSessionId,
        harnessRunId: `00000000-0000-4000-9000-${String(sessionCounter).padStart(12, '0')}`,
        turn: 0,
        window: createTranscriptAccumulator({ runtimeSessionId, generation: 1 }),
        unsubscribe: () => undefined,
      }
      conversation.unsubscribe = log.subscribe(runtimeSessionId, (event) => {
        conversation.window = acceptRuntimeEvent(conversation.window, event)
      })
      return conversation
    }

    function append(
      conversation: Conversation,
      kind: RuntimeEventKind,
      payload: unknown,
      id: string
    ): void {
      const event = log.append({
        runtimeSessionId: conversation.runtimeSessionId,
        harnessRunId: conversation.harnessRunId,
        generation: 1,
        kind,
        source: 'native',
        confidence: 'authoritative',
        payload,
        sourceEventId: `${conversation.runtimeSessionId}:${id}`,
      })
      if (event) eventsAppended += 1
    }

    /** One turn: a prompt, a streamed reply, the reply's final message and a result. */
    function takeTurn(conversation: Conversation): void {
      conversation.turn += 1
      const turn = conversation.turn
      append(
        conversation,
        'turn.user_input',
        { text: `Question ${turn}: what changed?` },
        `u${turn}`
      )
      const parts = ['Here is ', 'what changed ', `in turn ${turn}: `, 'nothing unexpected.']
      const messageId = `m-${conversation.runtimeSessionId}-${turn}`
      parts.forEach((text, deltaIndex) =>
        append(
          conversation,
          'turn.assistant_delta',
          { messageId, deltaIndex, text },
          `d${turn}-${deltaIndex}`
        )
      )
      append(
        conversation,
        'turn.assistant_message',
        { messageId, supersedes: 'deltas', text: parts.join('') },
        `m${turn}`
      )
      append(
        conversation,
        'turn.result',
        { messageId, summary: `Turn ${turn} finished.` },
        `r${turn}`
      )
      // The client draws the conversation as the Agent view does.
      const items = projectTranscriptEvents(conversation.window.events)
      buildChatTurns(items)
      renders += 1
      turnsCompleted += 1
    }

    const open: Conversation[] = yield* hostSync(() =>
      Array.from({ length: conversations }, openConversation)
    )
    const samples: Sample[] = []
    const laneStarted = performance.now()
    let nextSample = 0
    const failure: string | undefined = yield* Effect.gen(function* () {
      while (performance.now() - laneStarted < durationMs) {
        yield* hostSync(() => {
          for (let index = 0; index < open.length; index += 1) {
            takeTurn(open[index])
            // Every 25 turns a conversation is archived and a new one opens in its place.
            if (open[index].turn % 25 === 0) {
              open[index].unsubscribe()
              open[index] = openConversation()
              archived += 1
            }
          }
          const elapsed = performance.now() - laneStarted
          if (elapsed >= nextSample) {
            samples.push(sample(elapsed))
            nextSample = elapsed + sampleMs
          }
        })
        // Yield, as a real host does between harness frames.
        yield* Effect.sleep(1)
      }
      yield* hostSync(() => samples.push(sample(performance.now() - laneStarted)))
    }).pipe(
      Effect.as(undefined),
      Effect.catch((error) => Effect.succeed(failureMessage(error.original))),
      Effect.ensuring(
        Effect.sync(() => {
          for (const conversation of open) conversation.unsubscribe()
        })
      )
    )

    const windowsBounded = open.every((conversation) => conversation.window.events.length <= 1_000)
    const logBounded = log.events().length <= eventBounds.maxTotal
    const verdict: SoakVerdict = failure
      ? { status: 'failed', problems: [failure] }
      : yield* hostSync(() => judgeChatSoak(samples))
    if (!windowsBounded) verdict.problems.push('a client window held more than 1,000 events')
    if (!logBounded) verdict.problems.push('the event log held more than its bound')
    const status = failure || !windowsBounded || !logBounded ? 'failed' : verdict.status
    yield* hostNative(() =>
      writeLaneSummary('chat-soak', {
        command: 'bun scripts/performance/chat-multi-conversation-soak.ts',
        status: status === 'passed' ? 'passed' : 'failed',
        startedAt,
        details: {
          verdict: status,
          durationMs,
          elapsedMs: Math.round(performance.now() - laneStarted),
          concurrentConversations: conversations,
          sessionsOpened: sessionCounter,
          conversationsArchived: archived,
          turnsCompleted,
          eventsAppended,
          renders,
          retainedEvents: log.events().length,
          sampleIntervalMs: sampleMs,
          eventBounds: smallBounds
            ? { ...eventBounds, kind: 'smoke' }
            : { ...eventBounds, kind: 'production' },
          is24HourRecord: durationMs >= 86_400_000 && !smallBounds,
          ...verdict,
          samples,
        },
      })
    )
    return { status, verdict, turnsCompleted, eventsAppended, archived, samples, laneStarted }
  })

/** The soak as the lane runs it: its exit code is 0 only for a passed verdict. */
const mainEffect = Effect.gen(function* () {
  const startedAt = new Date()
  const result = yield* Effect.scoped(soakEffect(startedAt))
  console.log(
    `chat soak ${result.status}: ${conversations} concurrent conversations, ${result.turnsCompleted} turns, ${result.eventsAppended} events, ${result.archived} archived, ${result.samples.length} samples over ${Math.round((performance.now() - result.laneStarted) / 1000)}s` +
      (result.verdict.problems?.length ? `; ${result.verdict.problems.join('; ')}` : '')
  )
  process.exitCode = result.status === 'passed' ? 0 : 1
})

if (import.meta.main) {
  await runHostMain(mainEffect)
  // The event log may hold handles open; the lane ends here with the code the verdict set.
  process.exit()
}

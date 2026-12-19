// Time to first visible agent reply (adea#449).
//
//   bun --conditions=development apps/desktop/scripts/first-reply-bench.ts deterministic \
//     [--samples 20] [--history 0,2000] [--coalesce both|on|off] [--json]
//   bun --conditions=development apps/desktop/scripts/first-reply-bench.ts summarize <traces.jsonl> [--json]
//
// `deterministic` runs a scripted provider through the real host path that turns harness updates
// into what Chat shows: the delta coalescer, the ACP event producer, the session event log (journal
// on disk) and Chat's transcript projection. The renderer is modelled as one frame after the first
// published text: first visible text is the first frame whose projected transcript holds reply
// text, so synchronous host work in the same tick delays it as it delays a paint. No model, network
// or credential is involved, so the numbers are steady enough for CI and compare a change against
// its baseline; they are not a provider's latency.
//
// `summarize` reads the traces the desktop host appends when it runs with ADEA_FIRST_REPLY_TRACE=1
// (<data dir>/dev-runtime/harness/first-reply-traces.jsonl) after live Codex or Claude turns, and
// prints the same p50/p95, timeout rate and phase table. Neither command sends anything anywhere.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createFirstReplyRecorder,
  formatFirstReplyReport,
  percentile,
  summarizeFirstReply,
  type FirstReplyDimensions,
  type FirstReplyRecorder,
  type FirstReplyTrace,
} from '../../../packages/types/src/first-reply-latency'
import { projectTranscriptEvents } from '../../../packages/dev-view/src/chat/presentation'
import type { RuntimeEvent } from '../../../packages/types/src/dev-runtime'
import { createAcpEventProducer } from '../shell/src/dev-runtime/harness/acp-event-producer'
import { createDeltaCoalescer } from '../shell/src/dev-runtime/harness/delta-coalescer'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'

const SCOPE = { accountId: 'bench', workspaceId: 'bench', runtimeNodeId: 'bench' }

/** What the scripted provider sends: a first stdout read holding a burst, then paced reads. */
export type ProviderScript = Readonly<{
  /** Delay before the harness is ready (a spawn and handshake), in ms. */
  harnessReadyMs: number
  /** Delay from the prompt to the first reply text (the provider's own latency), in ms. */
  firstTextMs: number
  /** Text chunks in the first read (Claude Code sends about one per token). */
  burstChunks: number
  /** Further reads after the burst, `pacedChunks` chunks each, `paceMs` apart. */
  pacedReads: number
  pacedChunks: number
  paceMs: number
  chunkText: string
}>

export const DEFAULT_SCRIPT: ProviderScript = {
  harnessReadyMs: 0,
  firstTextMs: 0,
  burstChunks: 200,
  pacedReads: 10,
  pacedChunks: 20,
  paceMs: 10,
  chunkText: 'word ',
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
/** One renderer frame: runs after every synchronous task queued ahead of it. */
const nextFrame = () => new Promise<void>((resolve) => setImmediate(resolve))

export type DeterministicSample = Readonly<{
  trace: FirstReplyTrace
  /** Events the reply became, and when its whole text was visible (ms after submit). */
  replyEvents: number
  completeVisibleMs: number
  text: string
}>

/**
 * One turn of the deterministic provider. `history` events already in the session stand for a
 * long conversation: each append validates against the session's retained events.
 */
export async function runDeterministicTurn(options: {
  recorder: FirstReplyRecorder
  dimensions: FirstReplyDimensions
  key: string
  coalesce: boolean
  history: number
  script?: ProviderScript
  timeoutMs?: number
}): Promise<DeterministicSample> {
  const script = options.script ?? DEFAULT_SCRIPT
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-first-reply-'))
  try {
    const log = createSessionEventLog({ dataDir, scope: SCOPE, maxPerSession: 100_000 })
    const session = { id: 'bench-session', generation: 1 }
    // Earlier turns of the conversation.
    const prior = createAcpEventProducer({ events: log, session, harnessRunId: 'bench-prior' })
    for (let turn = 0; turn * 3 < options.history; turn += 1) {
      prior.observe({
        sessionUpdate: 'agent_message_chunk',
        messageId: `prior-${turn}`,
        content: { type: 'text', text: 'earlier reply' },
      })
      prior.observe({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    }
    const { recorder, key } = options
    const producer = createAcpEventProducer({ events: log, session, harnessRunId: 'bench-run' })
    const observe = (update: unknown) => {
      const result = producer.observe(update)
      if (result.outcome === 'refused') throw new Error(`producer refused: ${result.reason}`)
    }
    const coalescer = createDeltaCoalescer({ deliver: observe })
    const intake = (update: unknown) =>
      options.coalesce ? coalescer.push(update) : observe(update)

    // The renderer: one frame after any published event, projecting what Chat would show.
    const shown: RuntimeEvent[] = []
    let frameQueued = false
    let expected = ''
    let completeAt: number | undefined
    let start = 0
    const visibleText = (): string =>
      projectTranscriptEvents(shown)
        .filter((row) => row.role === 'assistant' && row.kind === 'turn.assistant_delta')
        .map((row) => row.body ?? row.text ?? '')
        .join('')
    const frame = async () => {
      await nextFrame()
      frameQueued = false
      const text = visibleText()
      if (text.length > 0) recorder.mark(key, 'first_visible_text')
      if (completeAt === undefined && expected.length > 0 && text === expected)
        completeAt = performance.now() - start
    }
    const pending: Promise<void>[] = []
    const unsubscribe = log.subscribe(session.id, (event) => {
      if (event.harnessRunId !== 'bench-run') return
      shown.push(event)
      if (!frameQueued) {
        frameQueued = true
        pending.push(frame())
      }
    })

    start = performance.now()
    recorder.begin(key, options.dimensions)
    recorder.mark(key, 'accepted')
    if (script.harnessReadyMs > 0) await sleep(script.harnessReadyMs)
    recorder.mark(key, 'harness_ready')
    if (script.firstTextMs > 0) await sleep(script.firstTextMs)
    const chunk = (index: number) => ({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'bench-reply',
      content: { type: 'text', text: `${script.chunkText}${index} ` },
    })
    let index = 0
    const all: string[] = []
    const send = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        const update = chunk(index++)
        all.push(update.content.text)
        if (index === 1) recorder.mark(key, 'first_provider_text')
        intake(update)
      }
    }
    // One stdout read: every chunk in it is handled before the event loop turns.
    send(script.burstChunks)
    for (let read = 0; read < script.pacedReads; read += 1) {
      await sleep(script.paceMs)
      send(script.pacedChunks)
    }
    expected = all.join('')
    // The text of the reply is the deltas' text while the turn is open; end the turn after it shows.
    const deadline = performance.now() + (options.timeoutMs ?? 10_000)
    const done = () => completeAt !== undefined
    while (!done() && performance.now() < deadline) {
      await sleep(1)
      if (!frameQueued) {
        frameQueued = true
        pending.push(frame())
      }
    }
    await Promise.all(pending)
    intake({ sessionUpdate: 'prompt_response', stopReason: 'end_turn' })
    if (recorder.open(key)) recorder.timeout(key)
    unsubscribe()
    const replyEvents = log
      .events()
      .filter(
        (event) => event.harnessRunId === 'bench-run' && event.kind === 'turn.assistant_delta'
      ).length
    const trace = recorder.traces().findLast((each) => each.key === key)
    if (!trace) throw new Error('the turn left no trace')
    return { trace, replyEvents, completeVisibleMs: completeAt ?? NaN, text: expected }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

export async function runDeterministicBench(options: {
  samples: number
  histories: readonly number[]
  coalesce: readonly boolean[]
  script?: ProviderScript
}): Promise<
  Readonly<{
    traces: readonly FirstReplyTrace[]
    complete: Readonly<Record<string, { p50: number; p95: number; events: number }>>
  }>
> {
  const recorder = createFirstReplyRecorder({ capacity: 100_000 })
  const complete: Record<string, number[]> = {}
  const events: Record<string, number> = {}
  for (const history of options.histories)
    for (const coalesce of options.coalesce) {
      // The model slot carries the variant, so each is its own scenario row.
      const label = `fixture-${coalesce ? 'coalesced' : 'per-chunk'}-history-${history}`
      for (let sample = 0; sample < options.samples; sample += 1) {
        const result = await runDeterministicTurn({
          recorder,
          key: `${label}:${sample}`,
          coalesce,
          history,
          ...(options.script ? { script: options.script } : {}),
          dimensions: {
            start: 'warm',
            checkout: 'existing',
            host: 'local',
            route: 'in_process',
            harness: 'fixture',
            model: label,
          },
        })
        ;(complete[label] ??= []).push(result.completeVisibleMs)
        events[label] = result.replyEvents
      }
    }
  return {
    traces: recorder.traces(),
    complete: Object.fromEntries(
      Object.entries(complete).map(([label, values]) => [
        label,
        { p50: percentile(values, 50), p95: percentile(values, 95), events: events[label] ?? 0 },
      ])
    ),
  }
}

function argument(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}

async function main(args: readonly string[]): Promise<void> {
  const json = args.includes('--json')
  const command = args[0]
  if (command === 'summarize') {
    const file = args[1]
    if (!file) throw new Error('usage: first-reply-bench.ts summarize <traces.jsonl> [--json]')
    const traces = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as FirstReplyTrace)
    const summary = summarizeFirstReply(traces)
    console.log(json ? JSON.stringify(summary, null, 2) : formatFirstReplyReport(summary))
    return
  }
  if (command !== 'deterministic')
    throw new Error('usage: first-reply-bench.ts deterministic|summarize ... (see the file header)')
  const samples = Number(argument(args, '--samples') ?? 20)
  const histories = (argument(args, '--history') ?? '0,2000').split(',').map(Number)
  const mode = argument(args, '--coalesce') ?? 'both'
  const coalesce = mode === 'both' ? [false, true] : [mode === 'on']
  const result = await runDeterministicBench({ samples, histories, coalesce })
  const summary = summarizeFirstReply(result.traces)
  if (json) {
    console.log(JSON.stringify({ summary, complete: result.complete }, null, 2))
    return
  }
  console.log(`Deterministic provider, Bun ${Bun.version}, ${samples} samples per scenario.\n`)
  console.log(formatFirstReplyReport(summary))
  console.log('\n| Variant | Reply events | Whole reply visible p50 ms | p95 ms |')
  console.log('| --- | ---: | ---: | ---: |')
  for (const [label, row] of Object.entries(result.complete))
    console.log(`| ${label} | ${row.events} | ${row.p50.toFixed(2)} | ${row.p95.toFixed(2)} |`)
}

if (import.meta.main) await main(process.argv.slice(2))

import type { RuntimeEvent, Scope } from '@adea-ai/types/dev-runtime'
import {
  decodeRuntimeEventHistoryPage,
  type RuntimeEventHistoryPage,
} from '@adea-ai/types/dev-runtime-history'
import { buildDevCommand } from '../../browser/command'
import type { DevRuntimeService } from '../../platform'
import { ChatRuntimeError, executeChatCommand } from './commands'
import { CHAT_EVENT_RETENTION_LIMIT, type TranscriptAccumulator } from './transcript'

function invalid(
  code: 'identity_mismatch' | 'resync_required' | 'idempotency_conflict',
  message: string
): never {
  throw new ChatRuntimeError({ code, message, retryable: code === 'resync_required' })
}

export async function readRuntimeEventHistory(input: {
  service: DevRuntimeService
  scope: Scope
  runtimeSessionId: string
  /** The session's current generation, which authorizes the read. */
  generation: number
  /** An earlier generation of the same session to read instead. An older host refuses it. */
  earlierGeneration?: number
  beforeSequence?: string
  cursor?: string
  limit?: number
}): Promise<RuntimeEventHistoryPage> {
  const value = await executeChatCommand<unknown>(
    input.service,
    buildDevCommand({
      operation: 'dev.session.history',
      scope: input.scope,
      resource: {
        kind: 'runtime_session',
        id: input.runtimeSessionId,
        generation: input.generation,
      },
      body: {
        runtimeSessionId: input.runtimeSessionId,
        expectedGeneration: input.generation,
        ...(input.earlierGeneration !== undefined ? { generation: input.earlierGeneration } : {}),
        ...(input.beforeSequence !== undefined ? { beforeSequence: input.beforeSequence } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      },
    })
  )
  const page = decodeRuntimeEventHistoryPage(value)
  if (
    page.runtimeSessionId !== input.runtimeSessionId ||
    page.generation !== (input.earlierGeneration ?? input.generation) ||
    (input.beforeSequence !== undefined && page.beforeSequence !== input.beforeSequence)
  )
    invalid('identity_mismatch', 'History doesn’t match this session.')
  return page
}

const canonicalSequence = /^(?:0|[1-9]\d*)$/
function compareSequences(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  return left < right ? -1 : left > right ? 1 : 0
}
/** Next canonical uint64 decimal string; only called for validated sequences. */
function nextSequence(sequence: string): string {
  const digits = sequence.split('')
  let index = digits.length - 1
  while (index >= 0 && digits[index] === '9') {
    digits[index] = '0'
    index -= 1
  }
  if (index < 0) return `1${digits.join('')}`
  digits[index] = String(Number(digits[index]) + 1)
  return digits.join('')
}
function mergeOrderedEvents(
  existing: readonly RuntimeEvent[],
  added: readonly RuntimeEvent[]
): RuntimeEvent[] {
  const merged: RuntimeEvent[] = []
  let existingIndex = 0
  let addedIndex = 0
  while (existingIndex < existing.length && addedIndex < added.length) {
    const left = existing[existingIndex]!
    const right = added[addedIndex]!
    if (compareSequences(left.seq, right.seq) < 0) {
      merged.push(left)
      existingIndex += 1
    } else {
      merged.push(right)
      addedIndex += 1
    }
  }
  while (existingIndex < existing.length) merged.push(existing[existingIndex++]!)
  while (addedIndex < added.length) merged.push(added[addedIndex++]!)
  return merged
}

/** Backfill does not advance the live stream's acknowledgement/replay cursor. */
export function prependRuntimeHistory(
  state: TranscriptAccumulator,
  value: RuntimeEventHistoryPage
): TranscriptAccumulator {
  const page = decodeRuntimeEventHistoryPage(value)
  if (page.runtimeSessionId !== state.runtimeSessionId || page.generation !== state.generation)
    invalid('identity_mismatch', 'Transcript history belongs to another session generation.')
  if (['conflict', 'resync_required', 'stale_generation'].includes(state.availability.status))
    invalid('resync_required', 'Reattach the transcript before loading older history.')
  const merged = [...state.events]
  const sequences = new Map<string, number>()
  const sources = new Map<string, Map<string, number>>()
  const indexEvent = (
    event: (typeof merged)[number],
    index: number,
    seq: string,
    source: RuntimeEvent['source'],
    sourceEventId: string
  ) => {
    if (!sequences.has(seq)) sequences.set(seq, index)
    let ids = sources.get(source)
    if (!ids) sources.set(source, (ids = new Map()))
    if (!ids.has(sourceEventId)) ids.set(sourceEventId, index)
  }
  const liveEvents = state.events
  let existingOrdered = true
  let previousExisting: string | undefined
  for (let index = 0; index < liveEvents.length; index += 1) {
    const event = liveEvents[index]!
    const seq = event.seq
    indexEvent(event, index, seq, event.source, event.sourceEventId)
    if (!existingOrdered) continue
    if (!canonicalSequence.test(seq)) existingOrdered = false
    else if (previousExisting !== undefined && compareSequences(previousExisting, seq) >= 0)
      existingOrdered = false
    else previousExisting = seq
  }
  const added: RuntimeEvent[] = []
  let addedOrdered = true
  let previousAdded: string | undefined
  for (const event of page.items) {
    const bySequence = sequences.get(event.seq)
    const bySource = sources.get(event.source)?.get(event.sourceEventId)
    // `find` previously selected the earliest matching entry if the two keys
    // matched different entries; preserve that ordering even for unusual input.
    const index = Math.min(bySequence ?? Infinity, bySource ?? Infinity)
    const existing = merged[index]
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(event))
        invalid('idempotency_conflict', 'Transcript history conflicts with an accepted event.')
    } else {
      indexEvent(event, merged.length, event.seq, event.source, event.sourceEventId)
      merged.push(event)
      added.push(event)
      if (addedOrdered) {
        if (!canonicalSequence.test(event.seq)) addedOrdered = false
        else if (previousAdded !== undefined && compareSequences(previousAdded, event.seq) >= 0)
          addedOrdered = false
        else previousAdded = event.seq
      }
    }
  }
  const ordered = existingOrdered && addedOrdered
  const orderedEvents = ordered ? mergeOrderedEvents(liveEvents, added) : undefined
  if (orderedEvents) {
    for (let index = 1; index < orderedEvents.length; index += 1)
      if (orderedEvents[index]!.seq !== nextSequence(orderedEvents[index - 1]!.seq))
        invalid('resync_required', 'Transcript history has an unexplained gap.')
  } else {
    merged.sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1))
    for (let i = 1; i < merged.length; i++)
      if (BigInt(merged[i]!.seq) !== BigInt(merged[i - 1]!.seq) + 1n)
        invalid('resync_required', 'Transcript history has an unexplained gap.')
  }
  const sorted = orderedEvents ?? merged
  const events = sorted.slice(-CHAT_EVENT_RETENTION_LIMIT)
  // Backfill can replace a known boundary with a streak whose prefix is still
  // outside this page. Derive provenance from the final retained window, not
  // the old first event; a trimmed predecessor is the only available boundary.
  const dropped = sorted.length - events.length
  const assistantContextLost =
    events[0]?.kind === 'turn.assistant_delta' &&
    events[0].seq !== '1' &&
    (dropped > 0
      ? sorted[dropped - 1]?.kind === 'turn.assistant_delta'
      : events[0]?.seq !== state.events[0]?.seq || state.assistantContextLost === true)
  const oldestSequence = events[0]?.seq
  const newestSequence = events.at(-1)?.seq
  const complete =
    page.historyStart === 'generation_start' &&
    page.nextCursor === undefined &&
    oldestSequence === '1'
  return {
    ...state,
    ...(page.retainedFromSequence === null || page.retainedFromSequence === undefined
      ? {}
      : {
          retainedFloorSequence:
            state.retainedFloorSequence === undefined ||
            BigInt(page.retainedFromSequence) > BigInt(state.retainedFloorSequence)
              ? page.retainedFromSequence
              : state.retainedFloorSequence,
        }),
    events,
    assistantContextLost,
    availability: complete
      ? { status: 'available' }
      : {
          status: 'bounded',
          reason: page.nextCursor ? 'checkpoint_required' : 'retention',
          ...(oldestSequence ? { oldestSequence } : {}),
        },
    retention: {
      maxEvents: CHAT_EVENT_RETENTION_LIMIT,
      complete,
      ...(oldestSequence ? { oldestSequence } : {}),
      ...(newestSequence ? { newestSequence } : {}),
      ...(!complete
        ? { reason: page.nextCursor ? ('checkpoint_required' as const) : ('retention' as const) }
        : {}),
    },
  }
}

/** One mounted session's history request lifetime; shared UI owns scroll anchoring. */
/**
 * Aborts when either signal does. `AbortSignal.any` arrived in Safari 17.4, after the macOS 14
 * WebKit the desktop window may run on.
 */
function anySignal(first: AbortSignal, second: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([first, second])
  const controller = new AbortController()
  const abort = (source: AbortSignal) => () => controller.abort(source.reason)
  for (const source of [first, second]) {
    if (source.aborted) {
      controller.abort(source.reason)
      break
    }
    source.addEventListener('abort', abort(source), { once: true, signal: controller.signal })
  }
  return controller.signal
}

export function createRuntimeHistoryLoader(input: {
  state: () => TranscriptAccumulator
  commit: (state: TranscriptAccumulator) => void
  read: (options: { beforeSequence?: string; cursor?: string }) => Promise<RuntimeEventHistoryPage>
}) {
  const lifetime = new AbortController()
  let pending: Promise<void> | undefined
  let cursor: string | null | undefined
  let cursorAnchor: string | undefined
  const hasOlder = () => {
    const state = input.state()
    const oldest = state.events[0]?.seq
    const floor = state.retainedFloorSequence
    return (
      !lifetime.signal.aborted &&
      cursor !== null &&
      !['conflict', 'resync_required', 'stale_generation'].includes(state.availability.status) &&
      state.events.length < CHAT_EVENT_RETENTION_LIMIT &&
      BigInt(oldest ?? '0') > 1n &&
      (floor === undefined || BigInt(oldest ?? '0') > BigInt(floor))
    )
  }
  function loadOlder(options: { signal?: AbortSignal } = {}): Promise<void> {
    if (options.signal?.aborted)
      return Promise.reject(new DOMException('Transcript history load cancelled.', 'AbortError'))
    if (pending) return pending
    if (!hasOlder()) return Promise.resolve()
    const signal = options.signal ? anySignal(lifetime.signal, options.signal) : lifetime.signal
    if (signal.aborted)
      return Promise.reject(new DOMException('Transcript history load cancelled.', 'AbortError'))
    const mounted = input.state()
    const beforeSequence = mounted.events[0]!.seq
    const request = cursor && cursorAnchor === beforeSequence ? { cursor } : { beforeSequence }
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new DOMException('Transcript history load cancelled.', 'AbortError'))
      signal.addEventListener('abort', abort, { once: true })
    })
    let response: Promise<RuntimeEventHistoryPage>
    try {
      response = input.read(request)
    } catch (error) {
      signal.removeEventListener('abort', abort)
      return Promise.reject(error)
    }
    const task = Promise.race([response, cancelled])
      .then((page) => {
        if (signal.aborted)
          throw new DOMException('Transcript history load cancelled.', 'AbortError')
        const current = input.state()
        if (
          current.runtimeSessionId !== mounted.runtimeSessionId ||
          current.generation !== mounted.generation
        )
          invalid('identity_mismatch', 'The mounted transcript changed during history loading.')
        if (page.beforeSequence !== beforeSequence)
          invalid('identity_mismatch', 'Transcript history changed its insertion anchor.')
        const next = prependRuntimeHistory(current, page)
        input.commit(next)
        cursor = page.nextCursor ?? null
        cursorAnchor = next.events[0]?.seq
      })
      .finally(() => {
        signal.removeEventListener('abort', abort)
        if (pending === task) pending = undefined
      })
    pending = task
    return task
  }
  return { loadOlder, hasOlder, close: () => lifetime.abort() }
}

import { decodeCbor, decodeRuntimeBrowserEnvelope } from '@adea-ai/types/dev-runtime-browser'
import type { DevStreamFrame, RuntimeEvent } from '@adea-ai/types/dev-runtime'

import type { ChatRetentionTruth } from './types'

export const CHAT_EVENT_RETENTION_LIMIT = 1_000

export type TranscriptAvailability =
  | Readonly<{ status: 'available' }>
  | Readonly<{
      status: 'bounded'
      reason: 'retention' | 'sequence_gap' | 'checkpoint_required'
      oldestSequence?: string
      requestedFromSequence?: string
    }>
  | Readonly<{
      status: 'resync_required'
      reason: 'sequence_gap'
      expectedSequence: string
      receivedSequence: string
    }>
  | Readonly<{ status: 'stale_generation'; generation: number }>
  | Readonly<{ status: 'conflict'; sourceEventId: string }>

export type TranscriptAccumulator = Readonly<{
  runtimeSessionId: string
  generation: number
  fromSequence: string
  /** Lowest sequence the host says is still retained for this generation. */
  retainedFloorSequence?: string
  expectedSequence?: string
  events: readonly RuntimeEvent[]
  /** The leading assistant streak lost its prefix; never store raw redaction context. */
  assistantContextLost?: boolean
  availability: TranscriptAvailability
  retention: ChatRetentionTruth
  /** The code of the last `error` frame the host sent on this stream. */
  streamErrorCode?: string
  /**
   * The live stream ended, by a close frame or by the socket dropping, and delivers
   * nothing more. `cursorRejected` says the host refused the position the stream was
   * opened from (an `incompatible` close, or a close after a sequence or resync
   * error), so a reconnect must not ask for that position again.
   */
  streamClosed?: Readonly<{ code: StreamCloseCode; reason?: string; cursorRejected: boolean }>
}>

export type StreamCloseCode = Extract<DevStreamFrame, { type: 'close' }>['code'] | 'transport'

const CURSOR_ERRORS = new Set(['sequence_gap', 'resync_required'])

/** Record that the stream ended; a second close keeps the first, which says why. */
export function markStreamClosed(
  state: TranscriptAccumulator,
  code: StreamCloseCode,
  reason?: string
): TranscriptAccumulator {
  if (state.streamClosed !== undefined) return state
  return {
    ...state,
    streamClosed: {
      code,
      ...(reason !== undefined && reason !== '' ? { reason } : {}),
      cursorRejected:
        code === 'incompatible' ||
        (state.streamErrorCode !== undefined && CURSOR_ERRORS.has(state.streamErrorCode)),
    },
  }
}

/** A bounded-history notice should describe what the person can see, not invent a recovery dependency. */
export function transcriptHistoryNotice(
  retentionTruth: ChatRetentionTruth,
  availability: TranscriptAvailability
): string | undefined {
  if (retentionTruth.complete || availability.status === 'resync_required') return undefined
  return 'Showing the latest events only.'
}

function sequence(value: string): bigint {
  try {
    return BigInt(value)
  } catch {
    return -1n
  }
}

/**
 * Lookups over an accumulator window: the dedupe key and the sequences it
 * holds. Accepting a streamed event used to scan the whole window twice (up to
 * CHAT_EVENT_RETENTION_LIMIT events) for every delta.
 *
 * The accumulator stays an immutable value, so the index lives beside it, keyed
 * by the window array. An append hands the index on to the new window (and the
 * old window forgets it); a window seen without one (a sort, a caller that kept
 * an older state and accepted onto it) builds its own. A lookup is therefore
 * always against exactly the array it is asked about.
 */
type WindowIndex = { keys: Map<string, RuntimeEvent>; seqs: Set<string> }
const windowIndexes = new WeakMap<readonly RuntimeEvent[], WindowIndex>()

/** The host event log's dedupe key: session, generation, source and source event id. */
function eventKey(event: RuntimeEvent): string {
  return `${event.runtimeSessionId}\u0000${event.generation}\u0000${event.source}\u0000${event.sourceEventId}`
}

function indexOf(events: readonly RuntimeEvent[]): WindowIndex {
  const known = windowIndexes.get(events)
  if (known) return known
  const built: WindowIndex = { keys: new Map(), seqs: new Set() }
  for (const event of events) {
    built.keys.set(eventKey(event), event)
    built.seqs.add(event.seq)
  }
  windowIndexes.set(events, built)
  return built
}

/** Moves the previous window's index onto the appended window, dropping evicted events. */
function handOnIndex(
  previous: readonly RuntimeEvent[],
  next: readonly RuntimeEvent[],
  added: RuntimeEvent,
  evicted: readonly RuntimeEvent[]
): void {
  const index = windowIndexes.get(previous)
  if (!index) return
  windowIndexes.delete(previous)
  index.keys.set(eventKey(added), added)
  index.seqs.add(added.seq)
  for (const event of evicted) {
    index.keys.delete(eventKey(event))
    index.seqs.delete(event.seq)
  }
  windowIndexes.set(next, index)
}

// Both records already matched the full session/generation/source event key.
function sameEvent(left: RuntimeEvent, right: RuntimeEvent): boolean {
  return (
    left.kind === right.kind &&
    left.seq === right.seq &&
    JSON.stringify(left.payload) === JSON.stringify(right.payload)
  )
}

function retention(
  events: readonly RuntimeEvent[],
  requestedFrom: string,
  reason?: ChatRetentionTruth['reason']
): ChatRetentionTruth {
  // Both callers pass the canonical sequence-sorted accumulator window.
  const oldestSequence = events[0]?.seq
  const newestSequence = events.at(-1)?.seq
  // A log numbered from 1 starts at 1 when read from 0: that is its beginning, not a truncation.
  const bounded =
    oldestSequence !== undefined &&
    sequence(requestedFrom) < sequence(oldestSequence) &&
    !(sequence(requestedFrom) === 0n && sequence(oldestSequence) === 1n)
  const retentionReason = reason ?? (bounded ? ('retention' as const) : undefined)
  return {
    maxEvents: CHAT_EVENT_RETENTION_LIMIT,
    ...(oldestSequence !== undefined ? { oldestSequence } : {}),
    ...(newestSequence !== undefined ? { newestSequence } : {}),
    complete: retentionReason === undefined,
    ...(retentionReason !== undefined ? { reason: retentionReason } : {}),
  }
}

export function createTranscriptAccumulator(input: {
  runtimeSessionId: string
  generation: number
  fromSequence?: string
}): TranscriptAccumulator {
  const fromSequence = input.fromSequence ?? '0'
  return {
    runtimeSessionId: input.runtimeSessionId,
    generation: input.generation,
    fromSequence,
    events: [],
    assistantContextLost: sequence(fromSequence) > 0n,
    availability: { status: 'available' },
    retention: { maxEvents: CHAT_EVENT_RETENTION_LIMIT, complete: true },
  }
}

/** The window missed events: what was expected, and the sequence that arrived instead. */
function gapped(
  state: TranscriptAccumulator,
  received: string,
  expected = state.expectedSequence ?? state.fromSequence
): TranscriptAccumulator {
  return {
    ...state,
    availability: {
      status: 'resync_required',
      reason: 'sequence_gap',
      expectedSequence: expected,
      receivedSequence: received,
    },
  }
}

/**
 * Add a canonical event to a transcript. Events are deduped by the same key
 * as the host event log. A conflicting duplicate is surfaced and never
 * projected, and a sequence gap stops advancement until a fresh window is
 * attached.
 */
export function acceptRuntimeEvent(
  state: TranscriptAccumulator,
  event: RuntimeEvent
): TranscriptAccumulator {
  if (event.runtimeSessionId !== state.runtimeSessionId || event.generation !== state.generation)
    return state

  const index = indexOf(state.events)
  const existing = index.keys.get(eventKey(event))
  if (existing) {
    if (sameEvent(existing, event)) {
      // A resync can replay an event already held by backfill. It still
      // consumes the expected forward sequence; otherwise the next new frame
      // would be rejected as a gap even though no event is missing.
      if (state.expectedSequence === event.seq)
        return { ...state, expectedSequence: (sequence(event.seq) + 1n).toString() }
      return state
    }
    return {
      ...state,
      availability: { status: 'conflict', sourceEventId: event.sourceEventId },
    }
  }

  if (index.seqs.has(event.seq)) {
    return {
      ...state,
      availability: { status: 'conflict', sourceEventId: event.sourceEventId },
    }
  }

  const expected = state.expectedSequence
  const eventSequence = sequence(event.seq)
  if (expected !== undefined && eventSequence > sequence(expected)) {
    return {
      ...gapped(state, event.seq, expected),
      retention: retention(state.events, state.fromSequence, 'sequence_gap'),
    }
  }

  // Events almost always arrive in order. Appending after a lower last sequence gives exactly the
  // order the sort would, without re-sorting the whole window for every streamed delta; anything
  // else (an earlier sequence, an unparsable one) still takes the full sort.
  const last = state.events.at(-1)
  const appended = last === undefined || (eventSequence >= 0n && sequence(last.seq) < eventSequence)
  const events = appended
    ? [...state.events, event]
    : [...state.events, event].toSorted((left, right) =>
        sequence(left.seq) < sequence(right.seq) ? -1 : 1
      )
  const nextSequence = (eventSequence + 1n).toString()
  const bounded =
    events.length > CHAT_EVENT_RETENTION_LIMIT ? events.slice(-CHAT_EVENT_RETENTION_LIMIT) : events
  const dropped = events.length - bounded.length
  // An in-order append keeps the index current in O(1); a re-sorted window builds its own on demand.
  if (appended) handOnIndex(state.events, bounded, event, events.slice(0, dropped))
  const assistantContextLost =
    bounded[0]?.kind === 'turn.assistant_delta' &&
    (dropped > 0
      ? events[dropped - 1]?.kind === 'turn.assistant_delta'
      : state.assistantContextLost === true)
  const priorBoundedReason =
    state.availability.status === 'bounded' ? state.availability.reason : undefined
  const window = retention(bounded, state.fromSequence, priorBoundedReason)
  const boundedReason = window.reason
  return {
    ...state,
    expectedSequence:
      expected === undefined || eventSequence >= sequence(expected) ? nextSequence : expected,
    events: bounded,
    assistantContextLost,
    availability:
      boundedReason !== undefined
        ? {
            status: 'bounded',
            reason: boundedReason,
            oldestSequence: window.oldestSequence,
            ...(boundedReason === 'retention' ? { requestedFromSequence: state.fromSequence } : {}),
          }
        : { status: 'available' },
    retention: window,
  }
}

/**
 * Sources the host records itself and serves on its own stream: an ACP harness's events (`acp`),
 * and the events it reads from a harness's own session log while that harness runs in its TUI
 * (`native`, Chat UI over a live session).
 */
const HOST_RELAYED_SOURCES: ReadonlySet<unknown> = new Set(['acp', 'native'])

/**
 * The source an event is decoded under. The host serves its whole session log over one
 * authenticated stream and records each event's source: an event it relays (`HOST_RELAYED_SOURCES`)
 * keeps that source, and is accepted as such. Any other source must match the stream's own.
 * Refusing a relayed `native` event read it as a sequence gap: chat stopped at the first message
 * of a followed session log ("Transcript needs a fresh runtime event window"), and Reconnect
 * replayed the same event into the same refusal.
 */
export function relayedEventSource(
  value: unknown,
  source: RuntimeEvent['source']
): RuntimeEvent['source'] {
  const claimed =
    value !== null && typeof value === 'object' ? (value as { source?: unknown }).source : undefined
  return source === 'host' && HOST_RELAYED_SOURCES.has(claimed)
    ? (claimed as RuntimeEvent['source'])
    : source
}

/** Whether the window holds this event (by the host log's dedupe key). */
export function transcriptHolds(state: TranscriptAccumulator, event: RuntimeEvent): boolean {
  return indexOf(state.events).keys.has(eventKey(event))
}

/** The event a data frame carries, decoded under the stream's source; undefined when it is not one. */
export function decodeStreamEvent(
  bytes: Uint8Array,
  source: RuntimeEvent['source']
): RuntimeEvent | undefined {
  try {
    const decoded = decodeCbor(bytes)
    return decodeRuntimeBrowserEnvelope(decoded.value, {
      source: relayedEventSource(decoded.value, source),
    })
  } catch {
    return undefined
  }
}

/**
 * Apply an authenticated runtime event stream frame to the projection.
 * `decoded` is the data frame's event when the caller already decoded it
 * (the live stream does, to ack it), so the bytes are not decoded twice.
 */
export function acceptRuntimeStreamFrame(
  state: TranscriptAccumulator,
  frame: DevStreamFrame,
  source: RuntimeEvent['source'],
  decoded?: RuntimeEvent
): TranscriptAccumulator {
  if (frame.type === 'opened') {
    if (frame.generation !== state.generation)
      return {
        ...state,
        availability: { status: 'stale_generation', generation: frame.generation },
      }
    const openedSequence = sequence(frame.nextSequence)
    const requested = sequence(state.fromSequence)
    // A log numbered from 1 opens at 1 when asked for 0: that is its start, not a truncation.
    const truncated = openedSequence > requested && !(requested === 0n && openedSequence === 1n)
    return {
      ...state,
      expectedSequence: frame.nextSequence,
      assistantContextLost: truncated || state.assistantContextLost === true,
      availability: truncated
        ? {
            status: 'bounded',
            reason: 'retention',
            oldestSequence: frame.nextSequence,
            requestedFromSequence: state.fromSequence,
          }
        : state.availability,
      retention: {
        ...state.retention,
        complete: !truncated,
        ...(truncated ? { oldestSequence: frame.nextSequence, reason: 'retention' as const } : {}),
      },
    }
  }
  if (frame.type === 'data') {
    const event = decoded ?? decodeStreamEvent(frame.bytes, source)
    if (event === undefined || event.seq !== frame.sequence) return gapped(state, frame.sequence)
    return acceptRuntimeEvent(state, event)
  }
  if (frame.type === 'resync') {
    return {
      ...state,
      expectedSequence: frame.checkpointSequence,
      assistantContextLost: true,
      availability: {
        status: 'bounded',
        reason: frame.reason,
        oldestSequence: frame.checkpointSequence,
      },
      retention: {
        ...state.retention,
        complete: false,
        reason: frame.reason,
        oldestSequence: frame.checkpointSequence,
      },
    }
  }
  if (frame.type === 'error') return { ...state, streamErrorCode: frame.error.code }
  if (frame.type === 'close') {
    const closed = markStreamClosed(state, frame.code, frame.reason)
    return frame.code === 'stale_generation'
      ? {
          ...closed,
          availability: { status: 'stale_generation', generation: state.generation },
        }
      : closed
  }
  return state
}

/** Kinds that stream in bursts inside a turn and never end one on their own. */
const STREAMED_KINDS = new Set<string>(['turn.assistant_delta', 'tool.progress'])

/**
 * The newest event that can move a run's state (a turn ending, a tool
 * finishing, a lifecycle change), by sequence. The run state is asked again
 * when this changes: once per such event, not once per streamed token, and
 * still after the window is full and its length stops changing.
 */
export function runStateCursor(events: readonly RuntimeEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (!STREAMED_KINDS.has(event.kind)) return `${event.generation}:${event.seq}`
  }
  return undefined
}

export function transcriptWindow(
  events: readonly RuntimeEvent[],
  options: { runtimeSessionId: string; generation: number; fromSequence?: string; limit?: number }
): TranscriptAccumulator {
  const initial = createTranscriptAccumulator(options)
  const limit = Math.min(Math.max(options.limit ?? 100, 1), CHAT_EVENT_RETENTION_LIMIT)
  const fromSequence = sequence(options.fromSequence ?? '0')
  let state = initial
  for (const item of [...events]
    .filter(
      (event) =>
        event.runtimeSessionId === options.runtimeSessionId &&
        event.generation === options.generation &&
        sequence(event.seq) >= fromSequence
    )
    .toSorted((left, right) => (sequence(left.seq) < sequence(right.seq) ? -1 : 1))
    .slice(0, limit)) {
    state = acceptRuntimeEvent(state, item)
  }
  return state
}

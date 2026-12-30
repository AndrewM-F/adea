import {
  decodeRuntimeAssistantPayload,
  encodeCbor,
  isRuntimeAssistantEventKind,
  type RuntimeAssistantEventKind,
  type RuntimeEvent,
} from '../../../../../../packages/types/src/dev-runtime-wire'

/** The `runtime-events-v1` grant limit: one canonical-CBOR event per frame. */
const RUNTIME_EVENT_FRAME_BYTES_MAX = 65_536

/**
 * Refuse an assistant event whose canonical-CBOR encoding cannot be streamed.
 * Call it on the exact event to be stored (final sequence included) before
 * persistence or publication: JSON size is no proxy, because CBOR expands
 * numbers (a 3-byte `0.1` becomes 9) and the envelope adds its own bytes.
 * Nothing is truncated; the append fails and consumes no sequence.
 */
export function assertAssistantEventFitsFrame(event: RuntimeEvent): void {
  if (
    isRuntimeAssistantEventKind(event.kind) &&
    encodeCbor(event).byteLength > RUNTIME_EVENT_FRAME_BYTES_MAX
  )
    throw new TypeError(
      `event: maximum encoded assistant event size exceeded (${RUNTIME_EVENT_FRAME_BYTES_MAX} bytes)`
    )
}

function confidenceRankOf(confidence: string): number | undefined {
  if (confidence === 'untrusted_hint') return 0
  if (confidence === 'bounded_projection') return 1
  if (confidence === 'authoritative') return 2
  return undefined
}

export type AssistantMessageState = {
  confidence: [number, number, number]
  results: number
  finals: number
  deltas: number
  deltaIndexes: Map<number, number>
  maxDeltaIndex: number | undefined
}

export type AssistantEventIndex = Map<string, AssistantMessageState>

export type IndexedAssistantEvent = Readonly<{
  key: string
  kind: RuntimeAssistantEventKind
  rank: number | undefined
  deltaIndex: number | undefined
}>

function assistantMessageKey(event: RuntimeEvent, messageId: string): string {
  return JSON.stringify([
    event.generation,
    typeof event.harnessRunId,
    event.harnessRunId,
    typeof event.source,
    event.source,
    messageId,
  ])
}

/** Index one retained event; malformed legacy payloads establish no fence. */
export function addAssistantEvent(
  index: AssistantEventIndex,
  event: RuntimeEvent
): IndexedAssistantEvent | undefined {
  if (!isRuntimeAssistantEventKind(event.kind)) return undefined
  let payload: ReturnType<typeof decodeRuntimeAssistantPayload>
  try {
    payload = decodeRuntimeAssistantPayload(event.kind, event.payload)
  } catch {
    return undefined
  }
  const key = assistantMessageKey(event, payload.messageId)
  const rank = confidenceRankOf(event.confidence)
  let state = index.get(key)
  if (!state) {
    state = {
      confidence: [0, 0, 0],
      results: 0,
      finals: 0,
      deltas: 0,
      deltaIndexes: new Map(),
      maxDeltaIndex: undefined,
    }
    index.set(key, state)
  }
  if (rank !== undefined) state.confidence[rank]! += 1
  let deltaIndex: number | undefined
  if (event.kind === 'turn.result') state.results += 1
  else if (event.kind === 'turn.assistant_message') state.finals += 1
  else {
    deltaIndex = (payload as { deltaIndex: number }).deltaIndex
    state.deltas += 1
    state.deltaIndexes.set(deltaIndex, (state.deltaIndexes.get(deltaIndex) ?? 0) + 1)
    if (state.maxDeltaIndex === undefined || deltaIndex > state.maxDeltaIndex)
      state.maxDeltaIndex = deltaIndex
  }
  return { key, kind: event.kind, rank, deltaIndex }
}

export function removeAssistantEvent(
  index: AssistantEventIndex,
  entry: IndexedAssistantEvent
): void {
  const state = index.get(entry.key)
  if (!state) return
  if (entry.rank !== undefined) state.confidence[entry.rank]! -= 1
  if (entry.kind === 'turn.result') state.results -= 1
  else if (entry.kind === 'turn.assistant_message') state.finals -= 1
  else {
    state.deltas -= 1
    const deltaIndex = entry.deltaIndex!
    const count = state.deltaIndexes.get(deltaIndex) ?? 0
    if (count <= 1) {
      state.deltaIndexes.delete(deltaIndex)
      if (state.maxDeltaIndex === deltaIndex) {
        let max: number | undefined
        for (const candidate of state.deltaIndexes.keys())
          if (max === undefined || candidate > max) max = candidate
        state.maxDeltaIndex = max
      }
    } else state.deltaIndexes.set(deltaIndex, count - 1)
  }
  if (
    state.results === 0 &&
    state.finals === 0 &&
    state.deltas === 0 &&
    state.confidence[0] === 0 &&
    state.confidence[1] === 0 &&
    state.confidence[2] === 0
  )
    index.delete(entry.key)
}

/** Guard new appends, not replay reads: a replay may legitimately start at a final. */
export function assertAssistantEventOrder(
  index: ReadonlyMap<string, AssistantMessageState>,
  candidate: RuntimeEvent
): void {
  if (!isRuntimeAssistantEventKind(candidate.kind)) return
  const payload = decodeRuntimeAssistantPayload(candidate.kind, candidate.payload)
  const state = index.get(assistantMessageKey(candidate, payload.messageId))
  if (!state) {
    if (candidate.kind !== 'turn.assistant_delta') return
    if ((payload as { deltaIndex: number }).deltaIndex !== 0) {
      throw {
        code: 'resync_required',
        retryable: true,
        message: 'assistant delta gap; recover missing source events before appending',
      }
    }
    return
  }
  const rank = confidenceRankOf(candidate.confidence)
  let maxRank = -1
  for (let candidateRank = 0; candidateRank < 3; candidateRank += 1)
    if (state.confidence[candidateRank]! > 0) maxRank = candidateRank
  if (rank !== undefined && maxRank > rank) {
    throw {
      code: 'invalid_state',
      retryable: false,
      message: 'a weaker assistant observation cannot replace or close stronger text',
    }
  }
  if (state.results > 0) {
    throw {
      code: 'invalid_state',
      retryable: false,
      message: 'assistant message already has a result',
    }
  }
  if (candidate.kind === 'turn.result') return
  if (state.finals > 0) {
    throw {
      code: 'invalid_state',
      retryable: false,
      message: 'final assistant message already superseded its deltas',
    }
  }
  if (candidate.kind !== 'turn.assistant_delta') return
  const delta = payload as { deltaIndex: number }
  const expectedIndex = state.deltas === 0 ? 0 : (state.maxDeltaIndex ?? -1) + 1
  if (delta.deltaIndex < expectedIndex) {
    throw {
      code: 'idempotency_conflict',
      retryable: false,
      message: 'assistant delta index already exists; retry with its original sourceEventId',
    }
  }
  if (delta.deltaIndex !== expectedIndex) {
    throw {
      code: 'resync_required',
      retryable: true,
      message: 'assistant delta gap; recover missing source events before appending',
    }
  }
}

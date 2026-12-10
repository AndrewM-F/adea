import type { DevStreamFrame, RuntimeEvent, Scope } from '@adea-ai/types/dev-runtime'

import { buildDevCommand } from '../../browser/command'
import type { DevRuntimeService, DevStreamTransportSocket } from '../../platform'
import { ChatRuntimeError, eventSourceForStream, executeChatCommand } from './commands'
import {
  acceptRuntimeStreamFrame,
  createTranscriptAccumulator,
  decodeStreamEvent,
  markStreamClosed,
  transcriptHolds,
  type TranscriptAccumulator,
} from './transcript'

const identities = new WeakMap<RuntimeEvent, string>()

/** How long a page with no animation frames (hidden) waits before its owed credit goes out anyway. */
const ACK_HIDDEN_FALLBACK_MS = 100
/** The wait when there is no animation frame at all (a non-browser runtime). */
const ACK_NO_FRAME_MS = 16

/** Runs `run` on the next animation frame, or on the timer when no frame comes. */
function onNextAckFrame(run: () => void): () => void {
  if (typeof requestAnimationFrame !== 'function') {
    const timer = setTimeout(run, ACK_NO_FRAME_MS)
    return () => clearTimeout(timer)
  }
  const frame = requestAnimationFrame(run)
  const timer = setTimeout(run, ACK_HIDDEN_FALLBACK_MS)
  return () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
}

/** Built once per event: the registry's merge compares every retained event on each frame. */
export function eventIdentity(event: RuntimeEvent): string {
  let identity = identities.get(event)
  if (identity === undefined) {
    identity = `${event.generation}\u0000${event.source}\u0000${event.sourceEventId}`
    identities.set(event, identity)
  }
  return identity
}

export type RuntimeEventStream = Readonly<{
  state: () => TranscriptAccumulator
  /**
   * Registers a listener invoked on every accepted frame (and once on
   * close). Subscribing replaces polling: a surface that only re-reads
   * `state` on a timer wakes the UI thread forever while idle and still
   * renders up to one tick stale.
   */
  subscribe: (listener: (state: TranscriptAccumulator) => void) => () => void
  /**
   * The newest sequence the host has said it delivered (its replay-end
   * heartbeat), undefined until one arrives. The only proof a replay finished.
   */
  deliveredThrough: () => string | undefined
  /** Await this from MessageScroller.onLoadOlder; publication precedes resolution. */
  loadOlder: (options?: { signal?: AbortSignal }) => Promise<void>
  hasOlder: () => boolean
  close: () => void
}>

export type OpenRuntimeEventStreamInput = Readonly<{
  service: DevRuntimeService
  scope: Scope
  runtimeSessionId: string
  resource: { kind: string; id: string; generation: number }
  generation: number
  fromSequence?: string
  source?: RuntimeEvent['source']
  /** Called with each event the accumulator accepted, in stream order. */
  onAccepted?: (event: RuntimeEvent) => void
  onHistoryAccepted?: (events: readonly RuntimeEvent[]) => void
}>

/**
 * Mint a read-direction `runtime-events-v1` grant for one session generation
 * and fold its frames into a bounded transcript accumulator. Chat and the
 * History pane read the canonical event log through this one path; neither
 * keeps a second store.
 */
export async function openRuntimeEventStream(input: OpenRuntimeEventStreamInput): Promise<
  Omit<RuntimeEventStream, 'loadOlder' | 'hasOlder'> & {
    replaceTranscript: (state: TranscriptAccumulator, accepted?: () => void) => void
  }
> {
  const { service, scope, runtimeSessionId } = input
  const command = buildDevCommand({
    operation: 'dev.session.events',
    scope,
    body: {
      runtimeSessionId,
      expectedGeneration: input.generation,
      direction: 'read',
      ...(input.fromSequence !== undefined ? { fromSequence: input.fromSequence } : {}),
    },
    resource: input.resource,
  })
  const grant = await executeChatCommand<{
    resource: { generation: number }
    fromSequence: string
  }>(service, command)
  const transport = service.streams?.()
  if (!transport)
    throw new ChatRuntimeError({
      code: 'capability_unavailable',
      retryable: false,
      message: 'Runtime event stream is unavailable.',
    })
  let transcript = createTranscriptAccumulator({
    runtimeSessionId,
    generation: grant.resource.generation,
    fromSequence: grant.fromSequence,
  })
  let socket: DevStreamTransportSocket | undefined
  let deliveredThrough: string | undefined
  const pendingAcks: DevStreamFrame[] = []
  // Credit owed for accepted frames: the newest sequence and the bytes of every frame since the last
  // ack. One cumulative ack carries it, sent on the next animation frame (or when the stream closes).
  let dueAck: { throughSequence: string; availableCreditBytes: number } | undefined
  let cancelDueAck: (() => void) | undefined
  const clearDueAck = () => {
    cancelDueAck?.()
    cancelDueAck = undefined
    dueAck = undefined
  }
  const sendDueAck = () => {
    const due = dueAck
    clearDueAck()
    if (!due) return
    const ack: DevStreamFrame = {
      type: 'ack',
      throughSequence: due.throughSequence,
      availableCreditBytes: due.availableCreditBytes,
    }
    if (socket?.open) socket.send(ack)
    else pendingAcks.push(ack)
  }
  const owe = (sequence: string, bytes: number) => {
    if (dueAck) {
      dueAck.throughSequence = sequence
      dueAck.availableCreditBytes += bytes
      return
    }
    dueAck = { throughSequence: sequence, availableCreditBytes: bytes }
    cancelDueAck = onNextAckFrame(sendDueAck)
  }
  const listeners = new Set<(state: TranscriptAccumulator) => void>()
  const publish = () => {
    for (const listener of listeners) listener(transcript)
  }
  socket = transport.connect(grant as never, {
    onFrame: (frame) => {
      const source = eventSourceForStream({ source: input.source })
      if (frame.type === 'heartbeat') deliveredThrough = frame.throughSequence
      // Decoded once: the accumulator takes the same event the ack decision reads.
      const decoded = frame.type === 'data' ? decodeStreamEvent(frame.bytes, source) : undefined
      const decodedEvent =
        decoded !== undefined &&
        frame.type === 'data' &&
        decoded.seq === frame.sequence &&
        decoded.runtimeSessionId === runtimeSessionId &&
        decoded.generation === input.generation
          ? decoded
          : undefined
      transcript = acceptRuntimeStreamFrame(transcript, frame, source, decoded)
      if (frame.type === 'data' && decodedEvent) {
        // The window's own index answers whether the event landed (accepted
        // now, or already held), instead of a scan of every retained event.
        const accepted = transcriptHolds(transcript, decodedEvent)
        if (accepted) input.onAccepted?.(decodedEvent)
        if (
          accepted &&
          transcript.availability.status !== 'resync_required' &&
          transcript.availability.status !== 'conflict' &&
          transcript.availability.status !== 'stale_generation'
        )
          // A rejected frame is never owed credit; the accepted ones before it still are.
          owe(frame.sequence, frame.bytes.byteLength)
      }
      publish()
    },
    onClose: (_code, reason) => {
      // The socket ended with or without a close frame: nothing more will arrive, and
      // nothing owed can still be sent on it.
      clearDueAck()
      transcript = markStreamClosed(transcript, 'transport', reason)
      publish()
    },
  })
  for (const ack of pendingAcks) if (socket.open) socket.send(ack)
  return {
    state: () => transcript,
    deliveredThrough: () => deliveredThrough,
    replaceTranscript: (next, accepted) => {
      transcript = next
      accepted?.()
      publish()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: () => {
      // Credit already owed for accepted frames goes out before the socket closes.
      sendDueAck()
      listeners.clear()
      socket.close(1000, 'chat detached')
    },
  }
}

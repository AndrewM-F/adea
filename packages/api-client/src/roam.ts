// The client's side of Roam: calls and watches as plain request and answer pairs, so the same code
// runs over the desktop's local port and over any other carrier of a request. A watch is opened
// with one request; one waiting `next` request collects the events of all watches.
import {
  RoamError,
  type RoamConnection,
  type RoamErrorCode,
  type RoamOps,
} from '@adea-ai/types/roam'

export type RoamRequestKind = 'call' | 'cancel' | 'watch' | 'unwatch' | 'next' | 'host'
export type RoamFailure = Readonly<{ error: Readonly<{ code: string; reason?: string }> }>
/** One event of a watch, or its end. `seq` counts up within a stream. */
export type RoamFrame = Readonly<{
  seq: number
  id: string
  event?: unknown
  end?: true
  error?: RoamFailure['error']
}>

/** Carries one request to the machine that runs Roam. Rejects only when no answer came back. */
export type RoamSend = (kind: RoamRequestKind, body: Record<string, unknown>) => Promise<unknown>

const CODES: ReadonlySet<string> = new Set<RoamErrorCode>([
  'invalid',
  'unknown_op',
  'forbidden',
  'not_found',
  'conflict',
  'stale',
  'refused',
  'busy',
  'too_large',
  'unavailable',
  'unsupported',
  'cancelled',
  'failed',
  'off',
])

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

/** The value of an answered request, or a RoamError. */
export function roamAnswer(answer: unknown): unknown {
  const error = failure(answer)
  if (error) throw error
  return record(answer)?.ok
}

function failure(answer: unknown): RoamError | undefined {
  const row = record(answer)
  if (!row) return new RoamError('unavailable')
  if (row.error === undefined) return undefined
  const error = record(row.error)
  const code = typeof error?.code === 'string' && CODES.has(error.code) ? error.code : 'failed'
  return new RoamError(
    code as RoamErrorCode,
    typeof error?.reason === 'string' ? error.reason : undefined
  )
}

type Watch = {
  readonly op: string
  readonly input: unknown
  readonly onEvent: (event: never) => void
  readonly onWaiting: (() => void) | undefined
  readonly onEnd: ((error?: RoamError) => void) | undefined
  /** The id of the current opening. Each opening has a new one, so late frames are ignored. */
  wire: string
  opened: boolean
  /** Openings since its last event. One that opens and ends at once waits longer each time. */
  tries: number
  /** Roam answered it once, so an `off` is a time without Roam and not its end. */
  answered: boolean
}

const passing = (watch: Watch, error: RoamError | undefined) =>
  error?.code === 'unavailable' || (error?.code === 'off' && watch.answered)

/** One view's mistake is reported as uncaught and does not stop the other views' events. */
function tell(run: () => void): void {
  try {
    run()
  } catch (error) {
    queueMicrotask(() => {
      throw error
    })
  }
}

const defaultRetryMs = (attempt: number) => Math.min(250 * 2 ** attempt, 5_000)

export function createRoamConnection<Ops = RoamOps>(
  send: RoamSend,
  /** Pause before the given retry, counted from 0. */
  retryMs: (attempt: number) => number = defaultRetryMs
): RoamConnection<Ops> {
  const watches = new Map<string, Watch>()
  let stream: string = crypto.randomUUID()
  let after = 0
  let polling = false

  const ask = (kind: RoamRequestKind, body: Record<string, unknown>) =>
    send(kind, body).catch((): RoamFailure => ({ error: { code: 'unavailable' } }))
  const pause = (attempt: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, retryMs(attempt))
    })

  function end(watch: Watch, error?: RoamError): void {
    if (watches.delete(watch.wire)) tell(() => watch.onEnd?.(error))
  }

  async function open(watch: Watch): Promise<void> {
    for (;;) {
      watches.delete(watch.wire)
      const wire = crypto.randomUUID()
      const on = stream
      watch.wire = wire
      watch.opened = false
      watches.set(wire, watch)
      const answer = await ask('watch', { stream: on, id: wire, op: watch.op, input: watch.input })
      if (!watches.has(wire)) {
        void ask('unwatch', { stream: on, id: wire })
        return
      }
      const error = failure(answer)
      if (error && !passing(watch, error)) return end(watch, error)
      // Another watch may have found the stream gone while this one was opening on it.
      if (!error && on === stream) {
        watch.opened = true
        void poll()
        return
      }
      await pause(watch.tries++)
      if (!watches.has(wire)) return
    }
  }

  async function reopen(watch: Watch): Promise<void> {
    const { wire } = watch
    watch.opened = false
    if (watch.answered) tell(() => watch.onWaiting?.())
    await pause(watch.tries++)
    if (watches.has(wire)) await open(watch)
  }

  function deliver(value: unknown): void {
    const frame = record(value)
    if (typeof frame?.id !== 'string' || typeof frame.seq !== 'number' || frame.seq <= after) return
    after = frame.seq
    const watch = watches.get(frame.id)
    if (!watch) return
    if (frame.end !== true) {
      watch.tries = 0
      watch.answered = true
      return tell(() => watch.onEvent(frame.event as never))
    }
    const error = failure(frame)
    if (passing(watch, error)) void reopen(watch)
    else end(watch, error)
  }

  function renew(): void {
    stream = crypto.randomUUID()
    after = 0
  }

  async function poll(): Promise<void> {
    if (polling) return
    polling = true
    while (watches.size > 0) {
      const answer = record(await ask('next', { stream, after }))
      if (Array.isArray(answer?.frames)) {
        answer.frames.forEach(deliver)
        continue
      }
      // The machine no longer knows this stream, or was not reached: start a new one.
      renew()
      for (const watch of watches.values()) if (watch.opened) void reopen(watch)
      polling = false
      return
    }
    polling = false
    // The machine drops a stream that nobody reads, and would count a later one from the start.
    renew()
  }

  return {
    async call(op, input, options) {
      const signal = options?.signal
      if (signal?.aborted) throw new RoamError('cancelled')
      const id = crypto.randomUUID()
      const aborted = Promise.withResolvers<never>()
      const abort = () => {
        void ask('cancel', { id })
        aborted.reject(new RoamError('cancelled'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      try {
        const answer = await Promise.race([ask('call', { id, op, input }), aborted.promise])
        return roamAnswer(answer) as never
      } finally {
        signal?.removeEventListener('abort', abort)
      }
    },
    watch(op, input, { onEvent, onWaiting, onEnd }) {
      const watch: Watch = {
        op,
        input,
        onEvent,
        onWaiting,
        onEnd,
        wire: '',
        opened: false,
        tries: 0,
        answered: false,
      }
      void open(watch)
      return () => {
        if (watches.delete(watch.wire) && watch.opened)
          void ask('unwatch', { stream, id: watch.wire })
      }
    },
  }
}

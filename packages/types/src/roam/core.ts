// CONTRACT for the app side of Roam. Every view takes a RoamConnection as a prop and nothing else, so the same view works over the desktop's local
// port, and later over whatever carries phones and browsers. Lands as packages/types/src/roam/core.ts; the implementation is packages/api-client/src/roam.ts.

/** The bridge's codes (bridge-core/roam-bridge/protocol.ts), plus `off`: Roam is not in use for this workspace. */
export type RoamErrorCode =
  | 'invalid'
  | 'unknown_op'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'stale'
  | 'refused'
  | 'busy'
  | 'too_large'
  | 'unavailable'
  | 'unsupported'
  | 'cancelled'
  | 'failed'
  | 'off'

/** What call() rejects with. Word the text from `code` and `reason`; `message` is not for people. */
export class RoamError extends Error {
  readonly code: RoamErrorCode
  readonly reason: string | undefined
  constructor(code: RoamErrorCode, reason?: string) {
    super(reason ? `${code}: ${reason}` : code)
    this.name = 'RoamError'
    this.code = code
    this.reason = reason
  }
}

export type RoamCallOp = Readonly<{ mode: 'call'; input: unknown; output: unknown }>
export type RoamWatchOp = Readonly<{ mode: 'watch'; input: unknown; event: unknown }>

/** The operation names in `Ops` that have this mode. */
export type RoamOpName<Ops, Mode extends 'call' | 'watch'> = {
  [Name in keyof Ops]: Ops[Name] extends { mode: Mode } ? Name : never
}[keyof Ops] &
  string

export type RoamWatchHandlers<Event> = Readonly<{
  onEvent(event: Event): void
  /** The machine is out of reach after an event; the next one says how it stands. */
  onWaiting?(): void
  /** Called once, unless the caller stopped the watch. No error means that the source ended. */
  onEnd?(error?: RoamError): void
}>

/** One workspace's Roam. `Ops` is an area's map while you build, and every area's once joined. */
export interface RoamConnection<Ops> {
  /** Sent once. After `unavailable` the outcome is unknown: read the state again, never resend by yourself. */
  call<Name extends RoamOpName<Ops, 'call'>>(
    op: Name,
    input: Ops[Name] extends { input: infer Input } ? Input : never,
    options?: Readonly<{ signal?: AbortSignal }>
  ): Promise<Ops[Name] extends { output: infer Output } ? Output : never>
  /** Continues by itself after a reconnect; the first event after one is the whole current value. Returns stop(). */
  watch<Name extends RoamOpName<Ops, 'watch'>>(
    op: Name,
    input: Ops[Name] extends { input: infer Input } ? Input : never,
    handlers: RoamWatchHandlers<Ops[Name] extends { event: infer Event } ? Event : never>
  ): () => void
}

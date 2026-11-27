// The supervised Core session for this app: connects, keeps a live mirror of
// the core's terminals, and reconnects (resynchronizing the mirror from a
// fresh snapshot) when the connection drops. The core and its terminals
// outlive both a dropped connection and the app itself; this object only owns
// the connection.
import { CoreError, type CoreConnection } from './connection'
import { applyEvent, mirrorFromSnapshot, type TerminalMirror } from './mirror'
import type { CoreEvent, CoreTerminal } from './types'

type CoreHostState =
  | Readonly<{ status: 'starting' }>
  | Readonly<{ status: 'ready'; version: string; coreId: string }>
  /** The connection dropped; the host is dialing again. Terminals keep running in the core. */
  | Readonly<{ status: 'reconnecting'; message: string }>
  /** A permanent refusal (missing binary, incompatible core): retrying cannot help. */
  | Readonly<{ status: 'unavailable'; kind: string; message: string }>
  | Readonly<{ status: 'closed' }>

export type CoreHost = {
  state(): CoreHostState
  /** Resolves when the first connection is ready; rejects with the permanent refusal. */
  readonly ready: Promise<void>
  /** The live connection; throws a typed `unavailable` error while not ready. */
  connection(): CoreConnection
  terminals(): TerminalMirror
  /** Every core event, in order, after it has been applied to the mirror. */
  onEvent(callback: (event: CoreEvent) => void): () => void
  /** Fires after any change to the mirror (events, resync). */
  onTerminals(callback: (mirror: TerminalMirror) => void): () => void
  onState(callback: (state: CoreHostState) => void): () => void
  /** The binary and environment this host runs Core with, for the few steps only the command line has. */
  cli?(): Readonly<{ binary: string; env: Readonly<Record<string, string>> }>
  close(): void
}

export type CoreHostOptions = Readonly<{
  /** Opens one connection; throws a `CoreError` for permanent refusals. */
  open: () => Promise<CoreConnection>
  /** Delay before reconnect attempt `n` (0-based). */
  backoffMs?: (attempt: number) => number
  cli?: () => Readonly<{ binary: string; env: Readonly<Record<string, string>> }>
}>

const PERMANENT_KINDS = new Set(['incompatible', 'binary_missing'])
/**
 * `replaced`: an older core was asked to restart so the pinned one takes over; dial again. A core
 * that is still older after this many restarts is not going away, so it counts as incompatible.
 */
const MAX_REPLACEMENTS = 2

const defaultBackoff = (attempt: number): number => Math.min(500 * 2 ** attempt, 8_000)

// A listener's failure is the listener's: it never fails the connection that fed it.
function notify<T>(listeners: ReadonlySet<(value: T) => void>, value: T, what: string): void {
  for (const listener of listeners) {
    try {
      listener(value)
    } catch (error) {
      console.error(`[herdr-core] a ${what} listener failed`, error)
    }
  }
}

export function createCoreHost(options: CoreHostOptions): CoreHost {
  const backoff = options.backoffMs ?? defaultBackoff
  let state: CoreHostState = { status: 'starting' }
  let mirror: TerminalMirror = new Map()
  let current: CoreConnection | undefined
  let closed = false
  let resolveReady!: () => void
  let rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  // A refusal during startup rejects `ready`; unhandled it would end the process.
  ready.catch(() => undefined)
  const stateListeners = new Set<(state: CoreHostState) => void>()
  const terminalListeners = new Set<(mirror: TerminalMirror) => void>()
  const eventListeners = new Set<(event: CoreEvent) => void>()

  const setState = (next: CoreHostState) => {
    state = next
    notify(stateListeners, next, 'state')
  }
  const setMirror = (next: TerminalMirror) => {
    mirror = next
    notify(terminalListeners, next, 'terminal')
  }

  async function establish(): Promise<CoreConnection> {
    const connection = await options.open()
    try {
      return await synchronize(connection)
    } catch (error) {
      // The connection (and its `herdr-core connect` helper) is ours until it is handed back: a
      // failed subscribe or a throwing listener must end it, or every retry leaves one more helper
      // process running.
      connection.close()
      throw error
    }
  }

  async function synchronize(connection: CoreConnection): Promise<CoreConnection> {
    // Events at or below the snapshot's seq are already in it. Events can arrive before the
    // subscribe call returns its snapshot (Core sends them right behind the reply): they wait, and
    // the ones newer than the snapshot are applied on top of it instead of being overwritten by it.
    let floor = 0
    let waiting: CoreEvent[] | undefined = []
    const apply = (event: CoreEvent) => {
      if (event.seq <= floor) return
      setMirror(applyEvent(mirror, event))
      notify(eventListeners, event, 'event')
    }
    const snapshot = await connection.subscribe({
      onEvent: (event) => {
        if (waiting) waiting.push(event)
        else apply(event)
      },
      onMissed: (missed) => {
        floor = missed.seq
        setMirror(mirrorFromSnapshot(missed.terminals as readonly CoreTerminal[]))
      },
    })
    // A `missed` resync newer than the subscribe snapshot already replaced it.
    if (snapshot.seq >= floor) {
      floor = snapshot.seq
      setMirror(mirrorFromSnapshot(snapshot.terminals))
    }
    const early = waiting
    waiting = undefined
    for (const event of early) apply(event)
    return connection
  }

  async function run(): Promise<void> {
    let attempt = 0
    let replacements = 0
    let lastFailure: string | undefined
    for (;;) {
      if (closed) return
      try {
        const connection = await establish()
        if (closed) {
          connection.close()
          return
        }
        current = connection
        attempt = 0
        setState({
          status: 'ready',
          version: connection.hello.version,
          coreId: connection.hello.core.id,
        })
        resolveReady()
        await new Promise<void>((resolve) => connection.onClose(() => resolve()))
        current = undefined
        if (closed) return
        setState({ status: 'reconnecting', message: 'the Herdr Core connection closed' })
      } catch (error) {
        current = undefined
        let kind = error instanceof CoreError ? error.kind : 'unavailable'
        const message = error instanceof Error ? error.message : String(error)
        if (kind === 'replaced') {
          replacements += 1
          if (replacements > MAX_REPLACEMENTS) kind = 'incompatible'
        }
        if (PERMANENT_KINDS.has(kind)) {
          setState({ status: 'unavailable', kind, message })
          rejectReady(new CoreError(kind, message))
          return
        }
        if (closed) return
        // Say why once per distinct reason, so a dial that keeps failing is visible in the log.
        if (message !== lastFailure) console.warn(`[herdr-core] reconnecting: ${message}`)
        lastFailure = message
        setState({ status: 'reconnecting', message })
      }
      await Bun.sleep(backoff(attempt))
      attempt += 1
    }
  }
  void run()

  return {
    state: () => state,
    ready,
    connection: () => {
      if (!current || current.isClosed())
        throw new CoreError('unavailable', 'Herdr Core is not connected')
      return current
    },
    terminals: () => mirror,
    ...(options.cli ? { cli: options.cli } : {}),
    onTerminals: (callback) => {
      terminalListeners.add(callback)
      return () => terminalListeners.delete(callback)
    },
    onEvent: (callback) => {
      eventListeners.add(callback)
      return () => eventListeners.delete(callback)
    },
    onState: (callback) => {
      stateListeners.add(callback)
      return () => stateListeners.delete(callback)
    },
    close: () => {
      if (closed) return
      closed = true
      current?.close()
      setState({ status: 'closed' })
      rejectReady(new CoreError('unavailable', 'the Herdr Core host was closed'))
    },
  }
}

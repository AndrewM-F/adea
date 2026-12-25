// A paired machine's reads and writes of one of this machine's terminals (adea#315). The machine
// asks for output from a byte sequence it names; the pump keeps a bounded window of recent output
// per (asking key, terminal) and answers from it, waiting up to PEER_TERMINAL_MAX_WAIT_MS when
// there is nothing new. A sequence the window no longer holds (or a first read) starts a fresh
// viewer numbered from that sequence: Core repaints the current screen first, so the reader sees
// the terminal as it is now rather than a gap. A machine that shows one terminal in two windows reads
// it from two places: each place no window covers has a viewer of its own.
//
// Pumps nobody read for a minute are detached; the terminal and its program keep running here.
import {
  PEER_TERMINAL_MAX_READ_BYTES,
  PEER_TERMINAL_MAX_WAIT_MS,
  type PeerTerminalChunk,
} from '../../../../../../packages/types/src/peer-dev'
import type { PeerTerminalViewer } from '../terminal/register'

/** Output kept per pump; older bytes are dropped and a reader that far behind starts again. */
const WINDOW_BYTES = 1024 * 1024
const IDLE_MS = 60_000
/** Every open pane reads again well within this, so a viewer unread for longer is not on screen. */
const UNWATCHED_MS = 4_000
const MAX_PUMPS = 32
const MAX_PUMPS_PER_PEER = 8

export type OpenViewer = (request: {
  terminalId: string
  generation: number
  onData: (bytes: Uint8Array) => void
  onClose: (reason: 'exited' | 'lost') => void
}) => Promise<PeerTerminalViewer>

type Pump = {
  peerId: string
  terminalId: string
  generation: number
  /** The sequence of the first byte still held. */
  start: bigint
  chunks: Uint8Array[]
  held: number
  closed?: 'exited' | 'lost'
  viewer?: Promise<PeerTerminalViewer>
  waiters: Set<() => void>
  usedAt: number
  /** Reads and writes under way on it. */
  busy: number
  /** Where the last answer from it ended, which is where its reader asks next. */
  next?: bigint
}

export class PeerTerminalError extends Error {
  constructor(
    readonly code: 'not_found' | 'stale_generation' | 'busy' | 'invalid_state',
    message: string
  ) {
    super(message)
    this.name = 'PeerTerminalError'
  }
}

function end(pump: Pump): bigint {
  return pump.start + BigInt(pump.held)
}

function lost(from: bigint): PeerTerminalChunk {
  const sequence = from.toString()
  return { sequence, nextSequence: sequence, data: '', closed: 'lost' }
}

export function createPeerTerminalPump(input: {
  open: OpenViewer
  now?: () => number
  sleep?: (ms: number, wake: Set<() => void>) => Promise<void>
}) {
  const now = input.now ?? Date.now
  const pumps = new Set<Pump>()
  const of = (request: { peerId: string; terminalId: string }) =>
    [...pumps].filter(
      (pump) => pump.peerId === request.peerId && pump.terminalId === request.terminalId
    )

  const drop = (pump: Pump) => {
    pumps.delete(pump)
    // The output it held goes with it: a peer that lost its grant keeps nothing here.
    pump.chunks = []
    pump.start += BigInt(pump.held)
    pump.held = 0
    pump.closed = pump.closed ?? 'lost'
    for (const wake of pump.waiters) wake()
    void pump.viewer?.then((viewer) => viewer.detach()).catch(() => undefined)
  }

  let sweepTimer: ReturnType<typeof setTimeout> | undefined
  const sweep = () => {
    const at = now()
    for (const pump of pumps) if (at - pump.usedAt > IDLE_MS) drop(pump)
    // A viewer left attached counts as someone watching, which keeps the session from sleeping,
    // so idle ones go on their own and not only when another terminal is opened.
    clearTimeout(sweepTimer)
    sweepTimer = undefined
    if (pumps.size === 0) return
    const oldest = Math.min(...[...pumps].map((pump) => pump.usedAt))
    sweepTimer = setTimeout(sweep, oldest + IDLE_MS + 1 - at)
    ;(sweepTimer as { unref?: () => void }).unref?.()
  }

  const start = (peerId: string, terminalId: string, generation: number, from: bigint): Pump => {
    sweep()
    // What another window of that machine still reads stays; a viewer nobody can go on from goes.
    for (const pump of of({ peerId, terminalId })) {
      const followed =
        pump.next !== undefined && pump.next >= pump.start && now() - pump.usedAt <= UNWATCHED_MS
      if (pump.generation !== generation || pump.closed === 'lost' || (!pump.busy && !followed))
        drop(pump)
    }
    const own = () => [...pumps].filter((pump) => pump.peerId === peerId)
    const full = () => own().length >= MAX_PUMPS_PER_PEER || pumps.size >= MAX_PUMPS
    if (full()) {
      // Someone going from terminal to terminal leaves viewers behind: the oldest makes room.
      const [oldest] = (own().length >= MAX_PUMPS_PER_PEER ? own() : [...pumps])
        .filter((pump) => pump.busy === 0 && now() - pump.usedAt > UNWATCHED_MS)
        .toSorted((left, right) => left.usedAt - right.usedAt)
      if (oldest) drop(oldest)
    }
    if (full())
      throw new PeerTerminalError('busy', 'too many terminals are attached from that machine')
    const pump: Pump = {
      peerId,
      terminalId,
      generation,
      start: from,
      chunks: [],
      held: 0,
      waiters: new Set(),
      usedAt: now(),
      busy: 0,
    }
    pumps.add(pump)
    if (sweepTimer === undefined) sweep()
    pump.viewer = input.open({
      terminalId,
      generation,
      onData: (bytes) => {
        if (!pumps.has(pump) || bytes.byteLength === 0) return
        const skipped = Math.max(0, bytes.byteLength - WINDOW_BYTES)
        const retained = bytes.subarray(skipped)
        while (pump.held + retained.byteLength > WINDOW_BYTES) {
          const first = pump.chunks.shift()!
          pump.held -= first.byteLength
          pump.start += BigInt(first.byteLength)
        }
        pump.start += BigInt(skipped)
        pump.chunks.push(retained.slice())
        pump.held += retained.byteLength
        for (const wake of pump.waiters) wake()
      },
      onClose: (reason) => {
        pump.closed = reason
        for (const wake of pump.waiters) wake()
      },
    })
    pump.viewer.catch(() => {
      pump.closed = 'lost'
      for (const wake of pump.waiters) wake()
    })
    return pump
  }

  const wait =
    input.sleep ??
    ((ms: number, wake: Set<() => void>) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer)
          wake.delete(done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        wake.add(done)
      }))

  const take = (pump: Pump, from: bigint): PeerTerminalChunk => {
    let offset = Number(from - pump.start)
    const bytes = new Uint8Array(Math.min(pump.held - offset, PEER_TERMINAL_MAX_READ_BYTES))
    let written = 0
    for (const chunk of pump.chunks) {
      if (written === bytes.byteLength) break
      if (offset >= chunk.byteLength) {
        offset -= chunk.byteLength
        continue
      }
      const part = chunk.subarray(offset, offset + bytes.byteLength - written)
      bytes.set(part, written)
      written += part.byteLength
      offset = 0
    }
    const next = from + BigInt(bytes.byteLength)
    pump.next = next
    return {
      sequence: from.toString(),
      nextSequence: next.toString(),
      data: Buffer.from(bytes).toString('base64'),
      ...(pump.closed && next >= end(pump) ? { closed: pump.closed } : {}),
    }
  }

  return {
    /** Output from `from`, waiting up to `waitMs` when there is none yet. */
    async read(request: {
      peerId: string
      terminalId: string
      generation: number
      from: bigint
      waitMs?: number
    }): Promise<PeerTerminalChunk> {
      const { from } = request
      const holding = of(request).filter(
        (pump) =>
          pump.generation === request.generation &&
          from >= pump.start &&
          from <= end(pump) &&
          !(pump.closed === 'lost' && from >= end(pump))
      )
      let pump =
        holding.find((candidate) => candidate.next === from) ??
        holding.at(-1) ??
        start(request.peerId, request.terminalId, request.generation, from)
      const waitMs = Math.max(0, Math.min(request.waitMs ?? 0, PEER_TERMINAL_MAX_WAIT_MS))
      for (let attempt = 0; attempt < 2; attempt += 1) {
        pump.usedAt = now()
        pump.busy += 1
        try {
          // Output, an end or a failed attach wakes the wait early.
          if (from >= end(pump) && !pump.closed && waitMs > 0 && attempt === 0)
            await wait(waitMs, pump.waiters)
          await pump.viewer
        } catch (error) {
          drop(pump)
          throw error
        } finally {
          pump.busy -= 1
        }
        // A detached peer receives none of the viewer's buffered output.
        if (!pumps.has(pump)) return lost(from)
        if (from >= pump.start) return take(pump, from)
        // A burst can evict the cursor while this read waits. Core's next viewer repaints.
        if (attempt === 0)
          pump = start(request.peerId, request.terminalId, request.generation, from)
      }
      return lost(from)
    },

    /** Sends keystrokes through this peer's viewer, opening one when it has none. */
    async write(request: {
      peerId: string
      terminalId: string
      generation: number
      bytes: Uint8Array
    }): Promise<void> {
      const pump =
        of(request).findLast((held) => held.generation === request.generation && !held.closed) ??
        start(request.peerId, request.terminalId, request.generation, 0n)
      pump.usedAt = now()
      pump.busy += 1
      const viewer = await pump.viewer!.finally(() => (pump.busy -= 1))
      if (!pumps.has(pump) || pump.closed)
        throw new PeerTerminalError('invalid_state', 'terminal viewer detached before input')
      await viewer.write(request.bytes)
    },

    /** Detaches every viewer one peer holds (its grant ended), or all of them. */
    detach(peerId?: string) {
      for (const pump of pumps) if (peerId === undefined || pump.peerId === peerId) drop(pump)
    },

    size: () => pumps.size,
    /** The peers holding a viewer now. */
    peerIds: (): string[] => [...new Set([...pumps].map((pump) => pump.peerId))],
  }
}

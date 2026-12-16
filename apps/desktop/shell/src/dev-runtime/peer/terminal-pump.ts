// A paired machine's reads and writes of one of this machine's terminals (adea#315). The machine
// asks for output from a byte sequence it names; the pump keeps a bounded window of recent output
// per (asking key, terminal) and answers from it, waiting up to PEER_TERMINAL_MAX_WAIT_MS when
// there is nothing new. A sequence the window no longer holds (or a first read) starts a fresh
// viewer numbered from that sequence: Core repaints the current screen first, so the reader sees
// the terminal as it is now rather than a gap.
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
  const pumps = new Map<string, Pump>()
  const key = (peerId: string, terminalId: string) => `${peerId}\0${terminalId}`

  const drop = (pump: Pump) => {
    if (pumps.get(key(pump.peerId, pump.terminalId)) === pump)
      pumps.delete(key(pump.peerId, pump.terminalId))
    // The output it held goes with it: a peer that lost its grant keeps nothing here.
    pump.chunks = []
    pump.start += BigInt(pump.held)
    pump.held = 0
    pump.closed = pump.closed ?? 'lost'
    for (const wake of pump.waiters) wake()
    void pump.viewer?.then((viewer) => viewer.detach()).catch(() => undefined)
  }

  const sweep = () => {
    const at = now()
    for (const pump of pumps.values()) if (at - pump.usedAt > IDLE_MS) drop(pump)
  }

  const start = (peerId: string, terminalId: string, generation: number, from: bigint): Pump => {
    sweep()
    const existing = pumps.get(key(peerId, terminalId))
    if (existing) drop(existing)
    const own = [...pumps.values()].filter((pump) => pump.peerId === peerId).length
    if (own >= MAX_PUMPS_PER_PEER || pumps.size >= MAX_PUMPS)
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
    }
    pumps.set(key(peerId, terminalId), pump)
    pump.viewer = input.open({
      terminalId,
      generation,
      onData: (bytes) => {
        if (pumps.get(key(peerId, terminalId)) !== pump || bytes.byteLength === 0) return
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
    return {
      sequence: from.toString(),
      nextSequence: (from + BigInt(bytes.byteLength)).toString(),
      data: Buffer.from(bytes).toString('base64'),
      ...(pump.closed && from + BigInt(bytes.byteLength) >= end(pump)
        ? { closed: pump.closed }
        : {}),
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
      let pump = pumps.get(key(request.peerId, request.terminalId))
      if (
        !pump ||
        pump.generation !== request.generation ||
        request.from < pump.start ||
        request.from > end(pump) ||
        (pump.closed === 'lost' && request.from >= end(pump))
      )
        pump = start(request.peerId, request.terminalId, request.generation, request.from)
      const waitMs = Math.max(0, Math.min(request.waitMs ?? 0, PEER_TERMINAL_MAX_WAIT_MS))
      for (let attempt = 0; attempt < 2; attempt += 1) {
        pump.usedAt = now()
        // Output, an end or a failed attach wakes the wait early.
        if (request.from >= end(pump) && !pump.closed && waitMs > 0 && attempt === 0)
          await wait(waitMs, pump.waiters)
        try {
          await pump.viewer
        } catch (error) {
          drop(pump)
          throw error
        }
        // A detached peer receives none of the viewer's buffered output.
        if (pumps.get(key(request.peerId, request.terminalId)) !== pump) return lost(request.from)
        if (request.from >= pump.start) return take(pump, request.from)
        // A burst can evict the cursor while this read waits. Core's next viewer repaints.
        if (attempt === 0)
          pump = start(request.peerId, request.terminalId, request.generation, request.from)
      }
      return lost(request.from)
    },

    /** Sends keystrokes through this peer's viewer, opening one when it has none. */
    async write(request: {
      peerId: string
      terminalId: string
      generation: number
      bytes: Uint8Array
    }): Promise<void> {
      let pump = pumps.get(key(request.peerId, request.terminalId))
      if (!pump || pump.generation !== request.generation || pump.closed)
        pump = start(request.peerId, request.terminalId, request.generation, 0n)
      pump.usedAt = now()
      const viewer = await pump.viewer!
      if (pumps.get(key(request.peerId, request.terminalId)) !== pump || pump.closed)
        throw new PeerTerminalError('invalid_state', 'terminal viewer detached before input')
      await viewer.write(request.bytes)
    },

    /** Detaches every viewer one peer holds (its grant ended), or all of them. */
    detach(peerId?: string) {
      for (const pump of pumps.values())
        if (peerId === undefined || pump.peerId === peerId) drop(pump)
    },

    size: () => pumps.size,
    /** The peers holding a viewer now. */
    peerIds: (): string[] => [...new Set([...pumps.values()].map((pump) => pump.peerId))],
  }
}

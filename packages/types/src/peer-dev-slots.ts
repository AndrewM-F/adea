/*
 * How the app asking for Dev work on another machine shares out the requests that machine lets it
 * hold open (PEER_DEV_IN_FLIGHT_PER_PEER), the same way whichever route carries them: a direct
 * pairing (the desktop shell's pi-device/direct-machines.ts) or the account relay (the window's
 * createAccountPeerLink). A request past the limit waits here; sent, the machine would refuse it.
 */
import { PEER_DEV_IN_FLIGHT_PER_PEER, type PeerDevRequest } from './peer-dev'
import type { PeerDevAnswer } from './peer-dev-answer'

/** Leave room for input and other control requests while output reads wait for new bytes. */
const TERMINAL_READ_CONCURRENCY = PEER_DEV_IN_FLIGHT_PER_PEER - 1
const INPUT_ECHO_WINDOW_MS = 250
const INPUT_ECHO_WAIT_MS = 30
const PEER_DEV_MAX_WAITING = 32

type Slot = 'control' | 'output' | 'echo'
type Waiter = { request: PeerDevRequest; enter: (slot: Slot) => void }
type Slots = {
  open: number
  outputReads: number
  echoRead: boolean
  recentInput?: { terminalId: string; at: number }
  waiting: Waiter[]
}

function availableSlot(state: Slots, request: PeerDevRequest): Slot | undefined {
  if (state.open >= PEER_DEV_IN_FLIGHT_PER_PEER) return undefined
  if (request.operation !== 'peer.terminal.read') return 'control'
  if (state.outputReads < TERMINAL_READ_CONCURRENCY) return 'output'
  const recent = state.recentInput
  if (
    !state.echoRead &&
    recent &&
    recent.terminalId === request.body.terminalId &&
    performance.now() - recent.at < INPUT_ECHO_WINDOW_MS
  )
    return 'echo'
  return undefined
}

/** Runs each request once the machine it goes to has room for it. */
export function createPeerDevSlots() {
  const devSlots = new Map<string, Slots>()
  return async (
    id: string,
    request: PeerDevRequest,
    run: (request: PeerDevRequest) => Promise<PeerDevAnswer>
  ): Promise<PeerDevAnswer> => {
    let state = devSlots.get(id)
    if (!state)
      devSlots.set(id, (state = { open: 0, outputReads: 0, echoRead: false, waiting: [] }))
    const slots = state
    const available = availableSlot(slots, request)
    if (slots.waiting.length >= PEER_DEV_MAX_WAITING && !available)
      return { kind: 'refused', reason: 'busy', code: 'DIRECT_MACHINE_BUSY' }
    const enter = (kind: Slot) => {
      slots.open += 1
      if (kind === 'output') slots.outputReads += 1
      if (kind === 'echo') slots.echoRead = true
      if (
        request.operation === 'peer.terminal.write' &&
        typeof request.body.terminalId === 'string'
      )
        slots.recentInput = { terminalId: request.body.terminalId, at: performance.now() }
      return kind
    }
    const admission = available
      ? enter(available)
      : await new Promise<Slot>((resolve) =>
          slots.waiting.push({ request, enter: (kind) => resolve(enter(kind)) })
        )
    try {
      const wait = request.body.waitMs
      return await run(
        admission === 'echo' && typeof wait === 'number' && wait > INPUT_ECHO_WAIT_MS
          ? { ...request, body: { ...request.body, waitMs: INPUT_ECHO_WAIT_MS } }
          : request
      )
    } finally {
      slots.open -= 1
      if (admission === 'output') slots.outputReads -= 1
      if (admission === 'echo') slots.echoRead = false
      for (const [index, pending] of slots.waiting.entries()) {
        const kind = availableSlot(slots, pending.request)
        if (!kind) continue
        slots.waiting.splice(index, 1)
        pending.enter(kind)
        break
      }
      if (slots.open === 0 && slots.waiting.length === 0) devSlots.delete(id)
    }
  }
}

// Pi Roam of another machine, for a browser or a phone (adea#472): the same calls and watches the
// desktop window makes, each sent as one `peer.roam` request. Such a request is sealed on this
// device, opened only by that machine and checked there against this device's grant. Adea carries it
// and cannot read it. Nothing is ever sent to another machine instead.
import {
  PEER_ROAM_MAX_BODY_BYTES,
  peerJsonBytes,
  type PeerDevRequest,
} from '@adea-ai/types/peer-dev'
import type { PeerDevAnswer } from '@adea-ai/types/peer-dev-answer'
import type { RoamConnection, RoamErrorCode, RoamOps } from '@adea-ai/types/roam'

import { createRoamConnection, type RoamFailure, type RoamSend } from './roam'

/** Requests open at once beside the waiting `next`: the machine allows a device six in all. */
const AT_ONCE = 4
const BUSY_TRIES = 4
const BUSY_MS = 500

const failure = (code: RoamErrorCode, reason?: string): RoamFailure => ({
  error: { code, ...(reason ? { reason } : {}) },
})

/** Why the machine, or the way to it, did not let the request reach its Roam. */
function refusal(answer: PeerDevAnswer): RoamFailure | undefined {
  if (answer.kind === 'answered') {
    if (answer.status === 200) return undefined
    if (answer.status === 413 || answer.status === 507) return failure('too_large')
    if (answer.status === 403) return failure('forbidden')
    if (answer.status === 429) return failure('busy')
    if (answer.status === 400) return failure('unsupported', 'outdated')
    return failure('unavailable')
  }
  // The list of machines could not be read, or this one is not in it: without a connection both look
  // the same, so it is asked again rather than taken for an end of access.
  if (answer.code === 'RELAY_MACHINE_UNKNOWN') return failure('unavailable', 'host_unknown')
  switch (answer.reason) {
    case 'revoked':
    case 'no_grant':
    case 'pending':
    case 'view':
      return failure('forbidden', answer.reason)
    case 'outdated':
      return failure('unsupported', 'outdated')
    case 'invalid':
      // A machine from before `peer.roam` refuses its name like any other it does not know.
      return answer.code === 'PEER_DEV_INVALID'
        ? failure('unsupported', 'outdated')
        : failure('failed')
    case 'busy':
      return failure('busy')
    default:
      return failure('unavailable', answer.reason)
  }
}

/** Whether nothing ran, so the same request may be sent again. */
const notRun = (answer: PeerDevAnswer) =>
  answer.kind === 'refused' ? answer.reason === 'busy' : answer.status === 429

export function createPeerRoamSend(
  input: Readonly<{
    /** One request to the machine, sealed to it. */
    send: (request: PeerDevRequest) => Promise<PeerDevAnswer>
    /** Resolves while someone can see the result. Following events waits for it. */
    shown?: () => Promise<void>
    busyMs?: number
  }>
): RoamSend {
  let open = 0
  const waiting: (() => void)[] = []
  /** Calls not answered yet, and whether they were cancelled before they were sent. */
  const calls = new Map<unknown, { cancelled: boolean }>()
  const enter = async () => {
    if (open < AT_ONCE) open += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
  }
  // The place goes straight to the next in line, so nobody else can take it in between.
  const leave = () => {
    const next = waiting.shift()
    if (next) next()
    else open -= 1
  }

  return async (kind, body) => {
    const request: PeerDevRequest = {
      v: 1,
      operation: 'peer.roam',
      body: { ...body, kind },
    }
    if (peerJsonBytes(request.body) > PEER_ROAM_MAX_BODY_BYTES) return failure('too_large')
    if (kind === 'next' || kind === 'watch') await input.shown?.()
    const held = calls.get(body.id)
    if (kind === 'cancel' && held) held.cancelled = true
    const call = { cancelled: false }
    if (kind === 'call') calls.set(body.id, call)
    // A stop must not wait behind the call it stops.
    const queued = kind === 'call' || kind === 'watch'
    if (queued) await enter()
    try {
      for (let tries = 1; ; tries += 1) {
        if (call.cancelled) return failure('cancelled')
        const answer = await input.send(request)
        if (notRun(answer) && tries < BUSY_TRIES) {
          const { promise, resolve } = Promise.withResolvers<void>()
          setTimeout(resolve, (input.busyMs ?? BUSY_MS) * 2 ** (tries - 1))
          await promise
          continue
        }
        const refused = refusal(answer)
        if (refused) return refused
        return answer.kind === 'answered' ? answer.body : undefined
      }
    } finally {
      if (kind === 'call') calls.delete(body.id)
      if (queued) leave()
    }
  }
}

/** A machine that is away is asked less and less often: up to every thirty seconds. */
const retryMs = (attempt: number) => Math.min(500 * 2 ** attempt, 30_000)

export function createPeerRoamConnection(
  input: Parameters<typeof createPeerRoamSend>[0]
): RoamConnection<RoamOps> {
  return createRoamConnection(createPeerRoamSend(input), retryMs)
}

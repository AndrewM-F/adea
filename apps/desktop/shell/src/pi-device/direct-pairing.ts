// The machine's side of a direct pairing (packages/types/src/direct-pair.ts): the one-time code
// and the CPace responder for each run. It knows nothing about HTTP; the listener
// (direct-listener.ts) hands it parsed bodies and returns what it answers.
//
// A code lives DIRECT_PAIR_CODE_TTL_MS, pairs one session and allows DIRECT_PAIR_CODE_ATTEMPTS runs:
// every share counts, whether its run later confirms or not, because each run is one online guess.
// The code is never logged, and is held only as the canonical bytes CPace hashes. A successful run
// burns the code at once, before the keyring is signed, so a second run racing it cannot confirm.
// One network (a /24 or a /64) may spend only DIRECT_PAIR_ATTEMPTS_PER_NETWORK of a code's
// attempts, so a stranger on the LAN cannot spend them all before the person with the code tries.
import { randomBytes } from 'node:crypto'

import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { CpaceAbort, startCpace } from '../../../../../packages/types/src/cpace'
import {
  canonicalDirectPairCode,
  DIRECT_PAIR_CODE_ATTEMPTS,
  DIRECT_PAIR_CODE_TTL_MS,
  DIRECT_PAIR_MAX_RUNS,
  DIRECT_PAIR_RUN_TTL_MS,
  directPairCi,
  directPairSid,
  encodeDirectPairBytes,
  generateDirectPairCode,
  parseDirectPairConfirm,
  parseDirectPairHello,
  parseDirectPairShare,
  type DirectPairHello,
} from '../../../../../packages/types/src/direct-pair'

/** Attempts on one code that one network (see `peerNetwork`) may spend. */
export const DIRECT_PAIR_ATTEMPTS_PER_NETWORK = 2

/**
 * The network an address belongs to, for limits that one machine could dodge by taking more
 * addresses: the /24 of an IPv4 address, the /64 of an IPv6 one.
 */
export function peerNetwork(address: string): string {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+)\.\d+$/i.exec(address)
  if (v4) return `${v4[1]}.0/24`
  if (!address.includes(':')) return address
  const [head = '', tail = ''] = address.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = address.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`
}

/** Who this machine is, as CI names the responder. Undefined while it cannot pair. */
export type DirectPairResponder = Readonly<{
  workspaceId: string
  primaryDeviceId: string
  primarySigningPublicKey: string
}>

/**
 * What this machine's person chose when they asked for the code: the access the paired session
 * gets here, and whether this machine also controls it (`both`, the reverse half of a two-way
 * link this machine asked for).
 */
export type DirectPairGrant = Readonly<{
  access: 'full' | 'view'
  direction: 'it-controls-this' | 'both'
}>

export const DIRECT_PAIR_DEFAULT_GRANT: DirectPairGrant = Object.freeze({
  access: 'full',
  direction: 'it-controls-this',
})

export type DirectPairingOptions = Readonly<{
  responder: () => DirectPairResponder | undefined
  /** Lists the paired session's keys with the code's grant and answers the signed keyring revision. */
  approve: (hello: DirectPairHello, grant: DirectPairGrant) => Promise<AuthorizedSenderKeyring>
  random?: (length: number) => Uint8Array
  now?: () => number
  /** One line per outcome; never the code, a share or a tag. */
  log?: (line: string) => void
}>

/** What the listener answers: an HTTP status and a JSON body. */
export type DirectPairAnswer = Readonly<{ status: number; body: unknown }>

type Run = {
  hello: DirectPairHello
  /** The address the run came from, for the per-address cap and the log. */
  peer: string
  ci: Uint8Array
  sid: Uint8Array
  generation: number
  expiresAt: number
  confirmation?: { verifyPeer(tag: Uint8Array): Uint8Array }
}

const refuse = (status: number, code: string): DirectPairAnswer => ({ status, body: { code } })

export function createDirectPairing(options: DirectPairingOptions) {
  const random = options.random ?? ((length: number) => new Uint8Array(randomBytes(length)))
  const now = options.now ?? Date.now
  const log = options.log ?? (() => undefined)
  let code:
    | {
        prs: Uint8Array
        expiresAt: number
        attempts: number
        byNetwork: Map<string, number>
        generation: number
        grant: DirectPairGrant
      }
    | undefined
  let generation = 0
  const runs = new Map<string, Run>()
  // The address of the last run that spent an attempt, for the log line a burn writes.
  let lastPeer = 'unknown'

  const sweep = () => {
    const at = now()
    for (const [id, run] of runs) if (at >= run.expiresAt) runs.delete(id)
  }
  const burn = (why: string) => {
    code = undefined
    runs.clear()
    log(why)
  }
  const liveCode = () => {
    if (code && now() >= code.expiresAt) {
      code = undefined
      runs.clear()
      log('the pairing code expired')
    }
    if (code && code.attempts >= DIRECT_PAIR_CODE_ATTEMPTS) {
      // Out of attempts: the code lives only while its last shared run may still confirm.
      sweep()
      let confirming = false
      for (const run of runs.values()) if (run.confirmation) confirming = true
      if (!confirming)
        burn(
          `the pairing code was burned after too many failed attempts (last from ${lastPeer}); run adea pair again`
        )
    }
    return code
  }

  return {
    /**
     * A new code, replacing any live one and its runs. Only the caller shows it. The session it
     * pairs gets `grant` (full access, the peer controls this machine, unless the person chose otherwise).
     */
    issueCode(
      grant: DirectPairGrant = DIRECT_PAIR_DEFAULT_GRANT
    ): Readonly<{ code: string; expiresAt: number }> {
      const shown = generateDirectPairCode(random)
      generation += 1
      runs.clear()
      code = {
        prs: canonicalDirectPairCode(shown)!,
        expiresAt: now() + DIRECT_PAIR_CODE_TTL_MS,
        attempts: 0,
        byNetwork: new Map(),
        generation,
        grant: { access: grant.access, direction: grant.direction },
      }
      return { code: shown, expiresAt: code.expiresAt }
    },
    /** Whether a code is live, so the pairing routes are open. */
    open: () => liveCode() !== undefined,
    /** Ends the live code, if any (serve stopping, or the operator cancelling). */
    close() {
      code = undefined
      runs.clear()
    },

    hello(body: unknown, peer = 'unknown'): DirectPairAnswer {
      const current = liveCode()
      if (!current) return refuse(404, 'DIRECT_PAIR_CLOSED')
      const responder = options.responder()
      if (!responder) return refuse(503, 'DIRECT_PAIR_UNAVAILABLE')
      const hello = parseDirectPairHello(body)
      if (!hello) return refuse(400, 'DIRECT_PAIR_INVALID')
      sweep()
      // Runs that have shared are bounded by the code's attempts; only waiting ones are capped
      // here. Each address holds one waiting run (a new hello replaces it), and when every slot
      // is taken the oldest waiting run gives way, so hellos alone cannot lock out the person
      // who holds the code.
      for (const [id, run] of runs) if (!run.confirmation && run.peer === peer) runs.delete(id)
      const waiting = [...runs].filter(([, run]) => !run.confirmation)
      if (waiting.length >= DIRECT_PAIR_MAX_RUNS) runs.delete(waiting[0]![0])
      const runId = encodeDirectPairBytes(random(16))
      const nonce = random(32)
      runs.set(runId, {
        hello,
        peer,
        ci: directPairCi(hello, responder),
        sid: directPairSid(hello.nonce, nonce),
        generation: current.generation,
        expiresAt: now() + DIRECT_PAIR_RUN_TTL_MS,
      })
      return {
        status: 200,
        body: { runId, nonce: encodeDirectPairBytes(nonce), ...responder },
      }
    },

    share(body: unknown, peer = 'unknown'): DirectPairAnswer {
      const current = liveCode()
      if (!current) return refuse(404, 'DIRECT_PAIR_CLOSED')
      const share = parseDirectPairShare(body)
      if (!share) return refuse(400, 'DIRECT_PAIR_INVALID')
      sweep()
      const run = runs.get(share.runId)
      if (!run || run.generation !== current.generation || run.confirmation || run.peer !== peer)
        return refuse(404, 'DIRECT_PAIR_RUN_UNKNOWN')
      if (current.attempts >= DIRECT_PAIR_CODE_ATTEMPTS) return refuse(404, 'DIRECT_PAIR_CLOSED')
      const network = peerNetwork(peer)
      const spent = current.byNetwork.get(network) ?? 0
      if (spent >= DIRECT_PAIR_ATTEMPTS_PER_NETWORK) {
        runs.delete(share.runId)
        log(`${peer} used up its network's attempts on this pairing code`)
        return refuse(429, 'DIRECT_PAIR_ATTEMPTS_USED')
      }
      current.byNetwork.set(network, spent + 1)
      current.attempts += 1
      lastPeer = peer
      const party = startCpace('responder', { prs: current.prs, ci: run.ci, sid: run.sid })
      let finished
      try {
        finished = party.finish({ share: share.share })
      } catch (error) {
        runs.delete(share.runId)
        if (!(error instanceof CpaceAbort)) throw error
        log(`a pairing attempt from ${peer} sent an invalid share`)
        if (current.attempts >= DIRECT_PAIR_CODE_ATTEMPTS)
          burn(
            `the pairing code was burned after too many failed attempts (last from ${peer}); run adea pair again`
          )
        return refuse(400, 'DIRECT_PAIR_INVALID')
      }
      run.confirmation = finished
      // The last allowed run may still confirm; no further run may start on this code.
      if (current.attempts >= DIRECT_PAIR_CODE_ATTEMPTS)
        for (const [id, other] of runs) if (other !== run) runs.delete(id)
      return {
        status: 200,
        body: {
          share: encodeDirectPairBytes(party.share),
          confirmation: encodeDirectPairBytes(finished.confirmation),
        },
      }
    },

    async confirm(body: unknown, peer = 'unknown'): Promise<DirectPairAnswer> {
      const current = liveCode()
      if (!current) return refuse(404, 'DIRECT_PAIR_CLOSED')
      const confirm = parseDirectPairConfirm(body)
      if (!confirm) return refuse(400, 'DIRECT_PAIR_INVALID')
      sweep()
      const run = runs.get(confirm.runId)
      if (!run?.confirmation || run.generation !== current.generation || run.peer !== peer)
        return refuse(404, 'DIRECT_PAIR_RUN_UNKNOWN')
      runs.delete(confirm.runId)
      try {
        run.confirmation.verifyPeer(confirm.confirmation)
      } catch (error) {
        if (!(error instanceof CpaceAbort)) throw error
        log(`a pairing attempt from ${peer} used the wrong code`)
        if (current.attempts >= DIRECT_PAIR_CODE_ATTEMPTS)
          burn(
            `the pairing code was burned after too many failed attempts (last from ${peer}); run adea pair again`
          )
        return refuse(403, 'DIRECT_PAIR_WRONG_CODE')
      }
      // Burned before the keyring is signed: one code pairs one session.
      const grant = current.grant
      code = undefined
      runs.clear()
      try {
        const keyring = await options.approve(run.hello, grant)
        log(
          grant.access === 'full'
            ? `paired "${run.hello.label}" directly; it can now run work on this machine`
            : `paired "${run.hello.label}" directly; it can read history on this machine but not run work`
        )
        return { status: 200, body: { keyring } }
      } catch (error) {
        log(`could not list the paired session: ${(error as Error)?.message}`)
        return refuse(409, 'DIRECT_PAIR_NOT_LISTED')
      }
    },
  }
}

export type DirectPairing = ReturnType<typeof createDirectPairing>

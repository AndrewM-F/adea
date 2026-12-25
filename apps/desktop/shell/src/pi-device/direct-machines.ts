// The machines this app paired directly with `adea serve --listen` and a one-time code
// (direct-client.ts). Each record holds that session's private keys, so the file is sealed with
// AES-256-GCM under a key derived from this device's seed (identity.ts), which lives in the OS
// credential store: a copied data directory opens nothing on its own.
//
// The window only ever sees `DirectMachine` summaries. Removing a machine forgets its keys here;
// the machine itself drops the session when its owner runs `adea sessions revoke`, and until then
// nobody holds the keys it would accept.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

import type {
  DirectConnection,
  DirectMachine,
  DirectMachineState,
  MachineControlLink,
  MachineDirection,
} from '../../../../../packages/types/src/dev-runtime'
import {
  isDirectPairAddress,
  parseDirectPairInvite,
  type DirectPairInvite,
} from '../../../../../packages/types/src/direct-pair'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import { deriveDirectMachinesKey, loadPiDeviceSeed } from './identity'
import { openJson, sealJson } from './sealed-json'
import { sealDirectReverseOffer, sendDirectReverseOffer } from './direct-reverse-offer'
import { RelayDeviceError } from '@adea-ai/api-client/relay-device-fetch'
import {
  PEER_DEV_IN_FLIGHT_PER_PEER,
  type PeerDevRequest,
} from '../../../../../packages/types/src/peer-dev'
import {
  DIRECT_ROUTE_LIMIT,
  DirectPairError,
  DirectPairSessionRevokedError,
  isDirectRouteFresh,
  openDirectMachineSession,
  pairDirectMachine,
  type DirectMachineRecord,
} from './direct-client'

/**
 * Where new turns run: this machine's own host only when the person chose it (or never chose a
 * machine); a chosen machine that is revoked, or a store that cannot be read, is unavailable.
 */
export type DirectChoice =
  | Readonly<{ kind: 'local' }>
  | Readonly<{ kind: 'direct'; id: string }>
  | Readonly<{ kind: 'unavailable' }>

/** How a machine answered a Dev request (adea#315), or why it did not. */
import {
  peerRefusalFromRelay,
  type PeerDevAnswer,
} from '../../../../../packages/types/src/peer-dev-answer'
export type { PeerDevAnswer }

/** Leave room for input and other control requests while output reads wait for new bytes. */
const TERMINAL_READ_CONCURRENCY = PEER_DEV_IN_FLIGHT_PER_PEER - 1
const INPUT_ECHO_WINDOW_MS = 250
const INPUT_ECHO_WAIT_MS = 30
const PEER_DEV_MAX_WAITING = 32

export type DirectMachineErrorCode =
  | 'invite_invalid'
  | 'name_invalid'
  | 'name_taken'
  | 'unknown_machine'
  | 'unreachable'
  | 'wrong_code'
  | 'refused'
  | 'store_corrupt'

/** A refusal the window can show. The message is fixed and never carries a key or a code. */
export class DirectMachineError extends Error {
  constructor(
    readonly code: DirectMachineErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'DirectMachineError'
  }
}

type Stored = Readonly<{
  id: string
  name: string
  pairedAt: string
  machineCode: string
  sessionCode: string
  state: DirectMachineState
  checkedAt?: string
  /** This app runs its agent turns on this machine instead of its own Pi host. */
  runsAgents?: boolean
  /**
   * `both` when the person asked for the machine to control this one too; `it-controls-this` when
   * they asked only for that (this app then never runs work there, and the machine drops this
   * session once it links back).
   */
  direction?: DirectPairDirection
  /**
   * Where the reverse half of a two-way link stands: offered to the machine (its person decides
   * there), not possible because nothing listens here, or refused by the machine.
   */
  reverse?: 'offered' | 'not_listening' | 'refused'
  record: DirectMachineRecord
}>

/** Which way a pairing links: this app controls the machine, or both control each other. */
export type DirectPairDirection = MachineDirection

/** A reverse pairing code this machine's own listener issued, for a two-way link. */
export type DirectReverseInvite = DirectPairInvite & Readonly<{ expiresAt: string }>

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
/** The pairing label rules (direct-pair.ts): letters, digits, space and `._'()-`. */
const LABEL_CHARACTER = /[^\p{L}\p{N} ._'()-]/gu

/** What this app calls itself to the machine (its serve log names it): the computer's name. */
export function directPairLabel(name: string = hostname()): string {
  const label = name
    .replace(/\.local$/i, '')
    .replace(LABEL_CHARACTER, '-')
    .slice(0, 64)
    .trim()
  return label.length > 0 ? label : 'ADEA'
}

function seal(key: Buffer, value: unknown): string {
  return sealJson(key, value)
}

function unsealMachines(key: Buffer, text: string): unknown {
  try {
    return openJson(key, text)
  } catch {
    throw new DirectMachineError('store_corrupt', 'the paired machines file cannot be read')
  }
}

function summary(stored: Stored, now: number, connection?: DirectConnection): DirectMachine {
  const key = stored.record.primarySigningPublicKey
  const bytes = typeof key === 'string' ? Buffer.from(key, 'base64url') : undefined
  const hostKeySha256 =
    bytes?.byteLength === 32 && bytes.toString('base64url') === key
      ? createHash('sha256').update(bytes).digest('hex')
      : undefined
  let state = stored.state
  if (state !== 'revoked') {
    if (connection?.lastError === 'revoked') state = 'revoked'
    else if (connection?.route?.current) state = 'reachable'
    else if (connection?.lastError === 'unreachable' || connection?.lastError === 'identity')
      state = 'unreachable'
    else if (
      connection?.route ||
      (state === 'reachable' && !isDirectRouteFresh(Date.parse(stored.checkedAt ?? ''), now))
    )
      state = 'paired'
  }
  return {
    id: stored.id,
    name: stored.name,
    addresses: [...stored.record.addresses],
    machineCode: stored.machineCode,
    ...(hostKeySha256 ? { adeaHostKeySha256: hostKeySha256 } : {}),
    sessionCode: stored.sessionCode,
    pairedAt: stored.pairedAt,
    state,
    ...(stored.checkedAt ? { checkedAt: stored.checkedAt } : {}),
    ...(connection && (connection.route || connection.lastError) ? { connection } : {}),
    ...(stored.runsAgents ? { runsAgents: true } : {}),
  }
}

/** The pairing failure the window shows, from the client's typed error. */
function pairFailure(error: unknown): DirectMachineError {
  if (!(error instanceof DirectPairError))
    return new DirectMachineError('refused', 'pairing failed')
  switch (error.code) {
    case 'DIRECT_PAIR_CODE_INVALID':
    case 'DIRECT_PAIR_ADDRESS_INVALID':
      return new DirectMachineError('invite_invalid', 'that pairing code is not valid')
    case 'DIRECT_PAIR_UNREACHABLE':
      return new DirectMachineError('unreachable', 'the machine did not answer at those addresses')
    case 'DIRECT_PAIR_WRONG_CODE':
      return new DirectMachineError('wrong_code', 'the code is wrong or has expired')
    default:
      if (error.detail === 'DIRECT_PAIR_CLOSED')
        return new DirectMachineError(
          'wrong_code',
          'the machine has no live code: run adea pair there again'
        )
      if (error.detail === 'DIRECT_PAIR_ATTEMPTS_USED')
        return new DirectMachineError(
          'wrong_code',
          'too many tries from this network: run adea pair there again'
        )
      return new DirectMachineError('refused', 'the machine refused the pairing')
  }
}

function sameSession(left: DirectMachineRecord, right: DirectMachineRecord): boolean {
  return left.signingSeed === right.signingSeed && left.addresses === right.addresses
}

function find(machines: readonly Stored[], id: string): Stored {
  const found = machines.find((machine) => machine.id === id)
  if (!found) throw new DirectMachineError('unknown_machine', 'no paired machine has that id')
  return found
}

function replace(machines: readonly Stored[], next: Stored): Stored[] {
  return machines.map((machine) => (machine.id === next.id ? next : machine))
}

export type DirectMachines = ReturnType<typeof createDirectMachines>

export function createDirectMachines(options: {
  /** The sealed file, under the app's data directory. */
  path: string
  /** The 32-byte sealing key (identity.ts `deriveDirectMachinesKey`). */
  key: () => Buffer
  now?: () => Date
  label?: () => string
  pair?: typeof pairDirectMachine
  openSession?: typeof openDirectMachineSession
  fetchImpl?: typeof fetch
  /**
   * A one-time code for this machine's own listener, offered to the other machine for a two-way
   * link; undefined while nothing listens here.
   */
  reverseInvite?: () => Promise<DirectReverseInvite | undefined>
  /** Which addresses pairing may dial; a test's loopback, otherwise the invite rules. */
  dialable?: (address: string) => boolean
}) {
  const now = options.now ?? (() => new Date())
  const pair = options.pair ?? pairDirectMachine
  const openSession = options.openSession ?? openDirectMachineSession
  let queue: Promise<unknown> = Promise.resolve()
  // One open session per machine for Dev requests, dropped when its record changes.
  const devSessions = new Map<
    string,
    {
      record: DirectMachineRecord
      session: ReturnType<typeof openSession>
      connection?: () => DirectConnection
    }
  >()
  type Slot = 'control' | 'output' | 'echo'
  type Waiter = { request: PeerDevRequest; enter: (slot: Slot) => void }
  type Slots = {
    open: number
    outputReads: number
    echoRead: boolean
    recentInput?: { terminalId: string; at: number }
    waiting: Waiter[]
  }
  const devSlots = new Map<string, Slots>()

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

  const slot = async (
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

  /** Runs one change at a time, so two pairings cannot both write from the same snapshot. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }

  // The file changes only here, so what was read or written last is what is on disk.
  let cache: Stored[] | undefined
  const read = (): Stored[] => {
    if (cache) return cache
    if (!existsSync(options.path)) return (cache = [])
    const value = unsealMachines(options.key(), readFileSync(options.path, 'utf8'))
    if (!Array.isArray(value))
      throw new DirectMachineError('store_corrupt', 'the paired machines file cannot be read')
    return (cache = value as Stored[])
  }
  const write = (machines: readonly Stored[]) => {
    cache = undefined
    if (machines.length === 0) {
      rmSync(options.path, { force: true })
    } else {
      writeFileDurably(options.path, seal(options.key(), machines), {
        mode: 0o600,
        directoryMode: 0o700,
      })
    }
    cache = [...machines]
  }

  function summarize(current: Stored): DirectMachine {
    const cached = devSessions.get(current.id)
    return summary(
      current,
      now().getTime(),
      cached && sameSession(current.record, cached.record) ? cached.connection?.() : undefined
    )
  }

  function startSession(current: Stored): ReturnType<typeof openSession> {
    return openSession(current.record, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      now,
      onRevision: (revision) =>
        void serial(async () => {
          const machines = read()
          const latest = machines.find((machine) => machine.id === current.id)
          if (
            !latest ||
            latest.record.signingSeed !== current.record.signingSeed ||
            latest.record.revision >= revision
          )
            return
          write(replace(machines, { ...latest, record: { ...latest.record, revision } }))
        }).catch(() => undefined),
    })
  }

  function sessionFor(current: Stored): ReturnType<typeof openSession> {
    const cached = devSessions.get(current.id)
    if (cached && sameSession(current.record, cached.record)) return cached.session
    const session = startSession(current)
    const entry: NonNullable<ReturnType<typeof devSessions.get>> = {
      record: current.record,
      session,
    }
    devSessions.set(current.id, entry)
    void session.then(
      (open) => {
        entry.connection = open.connection
      },
      () => {
        if (devSessions.get(current.id) === entry) devSessions.delete(current.id)
      }
    )
    return session
  }

  /** Offers the machine just paired a code for this machine's listener; never fails the pairing. */
  const reverseInviteOrNone = async (): Promise<DirectReverseInvite | undefined> => {
    try {
      return await options.reverseInvite?.()
    } catch {
      return undefined
    }
  }
  const offerReverse = async (
    result: Awaited<ReturnType<typeof pairDirectMachine>>,
    invite: DirectReverseInvite | undefined,
    reverseOnly: boolean
  ): Promise<NonNullable<Stored['reverse']>> => {
    if (!invite) return 'not_listening'
    try {
      const body = await sealDirectReverseOffer({
        record: result.record,
        keyring: result.keyring,
        invite,
        label: (options.label ?? directPairLabel)(),
        reverseOnly,
        now,
      })
      const status = await sendDirectReverseOffer({
        addresses: result.record.addresses,
        body,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      })
      return status === 202 ? 'offered' : 'refused'
    } catch {
      return 'refused'
    }
  }

  return {
    list(): DirectMachine[] {
      return read().map(summarize)
    },

    /** This app's links to the machines it controls, with which way each goes. */
    links(): MachineControlLink[] {
      return read().map((stored) => ({
        id: stored.id,
        name: stored.name,
        via: 'direct' as const,
        direction: stored.direction ?? ('this-controls-it' as const),
        state: stored.state,
        ...(stored.reverse ? { reverse: stored.reverse } : {}),
      }))
    },

    /**
     * The reverse half of a two-way link, on the machine that accepted the offer: pairs to the
     * machine that offered with the code it sealed, under a name made from its label.
     */
    async pairBack(input: Readonly<{ invite: DirectPairInvite; label: string }>) {
      const taken = new Set(read().map((machine) => machine.name.toLowerCase()))
      const base =
        input.label
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^[^A-Za-z0-9]+/, '')
          .slice(0, 28) || 'machine'
      let name = base
      for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base}-${n}`
      return this.pair({
        invite: { code: input.invite.code, addresses: [...input.invite.addresses] },
        name,
      })
    },

    /**
     * Pairs from the invite `adea pair` printed, under the name the person chose. With `both`, it
     * then offers the machine a code for this machine's own listener, so the machine's person can
     * link back (direct-reverse-offer.ts). `it-controls-this` alone is not a pairing this side can
     * make: the other machine pairs to this one with a code from here.
     */
    pair(
      input: Readonly<{
        invite: string | DirectPairInvite
        name: string
        direction?: DirectPairDirection
      }>
    ): Promise<DirectMachine> {
      return serial(async () => {
        const name = input.name.trim()
        if (!NAME.test(name))
          throw new DirectMachineError(
            'name_invalid',
            'a name is 1 to 32 letters, digits, dots, dashes or underscores'
          )
        // An invite already parsed is one this shell opened from a signed, sealed offer; its
        // addresses are checked again by the pairing itself.
        const invite =
          typeof input.invite === 'string' ? parseDirectPairInvite(input.invite) : input.invite
        if (!invite)
          throw new DirectMachineError(
            'invite_invalid',
            'paste the whole adea-pair: line that adea pair printed'
          )
        if (read().some((machine) => machine.name.toLowerCase() === name.toLowerCase()))
          throw new DirectMachineError('name_taken', `a paired machine is already named ${name}`)
        // Only being controlled needs this machine's listener first: without it the pairing would
        // give this app control of that machine, the opposite of what was asked.
        const reverseOnly = input.direction === 'it-controls-this'
        const ownInvite = reverseOnly ? await reverseInviteOrNone() : undefined
        if (reverseOnly && !ownInvite)
          throw new DirectMachineError(
            'refused',
            'run adea serve --listen on this machine first, so that machine can control it'
          )
        let result
        try {
          result = await pair({
            addresses: invite.addresses,
            code: invite.code,
            label: (options.label ?? directPairLabel)(),
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            ...(options.dialable ? { dialable: options.dialable } : {}),
          })
        } catch (error) {
          throw pairFailure(error)
        }
        const reverse =
          input.direction === 'both' || reverseOnly
            ? await offerReverse(result, ownInvite ?? (await reverseInviteOrNone()), reverseOnly)
            : undefined
        const machines = read()
        const at = now().toISOString()
        const stored: Stored = {
          id: randomUUID(),
          name,
          pairedAt: at,
          machineCode: result.machineFingerprint,
          sessionCode: result.sessionFingerprint,
          state: 'reachable',
          checkedAt: at,
          ...(input.direction === 'both' || reverseOnly ? { direction: input.direction } : {}),
          ...(reverse ? { reverse } : {}),
          record: result.record,
        }
        // Pairing the same machine again replaces the old session here; the old one stays listed
        // on the machine until its owner revokes it.
        const same = machines.find(
          (machine) =>
            machine.record.workspaceId === result.record.workspaceId &&
            machine.record.primarySigningPublicKey === result.record.primarySigningPublicKey
        )
        write(same ? replace(machines, { ...stored, id: same.id }) : [...machines, stored])
        return summary(same ? { ...stored, id: same.id } : stored, now().getTime())
      })
    },

    /** Reads the machine's signed keyring: reachable, unreachable, or revoked for good. */
    async check(
      id: string,
      discover?: (machineCode: string) => readonly string[]
    ): Promise<DirectMachine> {
      const current = find(read(), id)
      if (current.state === 'revoked') return summarize(current)
      let state: DirectMachineState
      let checkedAddress: string | undefined
      try {
        const session = await sessionFor(current)
        const hints = [...new Set(discover?.(current.machineCode) ?? [])]
          .filter(options.dialable ?? isDirectPairAddress)
          .filter((address) => !current.record.addresses.includes(address))
          .slice(0, DIRECT_ROUTE_LIMIT)
        if (hints.length) checkedAddress = await session.checkDiscoveredRoutes(hints)
        else await session.keyring({ refresh: true })
        state = 'reachable'
      } catch (error) {
        state = error instanceof DirectPairSessionRevokedError ? 'revoked' : 'unreachable'
      }
      return serial(async () => {
        const machines = read()
        const latest = find(machines, id)
        if (!sameSession(latest.record, current.record) || latest.state === 'revoked')
          return summarize(latest)
        const record =
          checkedAddress && !latest.record.addresses.includes(checkedAddress)
            ? {
                ...latest.record,
                addresses: [checkedAddress, ...latest.record.addresses].slice(
                  0,
                  DIRECT_ROUTE_LIMIT
                ),
              }
            : latest.record
        const next: Stored = {
          ...latest,
          state,
          checkedAt: now().toISOString(),
          record,
        }
        write(replace(machines, next))
        const cached = devSessions.get(id)
        if (cached && sameSession(latest.record, cached.record)) cached.record = record
        return summarize(next)
      })
    },

    /**
     * Where this app runs new agent turns. A machine the person chose that has since revoked this
     * session, or a store that cannot be read, is unavailable: never a silent switch to this
     * machine's own host, which only an explicit choice (or never choosing) selects.
     */
    chosen(): DirectChoice {
      let machines: Stored[]
      try {
        machines = read()
      } catch {
        return { kind: 'unavailable' }
      }
      const picked = machines.find((machine) => machine.runsAgents)
      if (!picked) return { kind: 'local' }
      return picked.state === 'revoked'
        ? { kind: 'unavailable' }
        : { kind: 'direct', id: picked.id }
    },

    /** Whether turns may still run on this machine: it is listed and has not revoked us. */
    usable(id: string): boolean {
      try {
        const machine = read().find((entry) => entry.id === id)
        return machine !== undefined && machine.state !== 'revoked'
      } catch {
        return false
      }
    },

    /** Runs agent turns on this machine (`undefined`: on this app's own Pi host again). */
    use(id: string | undefined): Promise<DirectMachine[]> {
      return serial(async () => {
        const machines = read()
        if (id !== undefined) {
          const target = find(machines, id)
          if (target.state === 'revoked')
            throw new DirectMachineError('refused', 'that machine revoked this session')
          if (target.direction === 'it-controls-this')
            throw new DirectMachineError(
              'refused',
              'that machine controls this one, not the other way'
            )
        }
        const next = machines.map((machine): Stored => {
          const { runsAgents: _runsAgents, ...rest } = machine
          return machine.id === id ? { ...rest, runsAgents: true } : rest
        })
        write(next)
        return next.map(summarize)
      })
    },

    /**
     * The sealed session to a paired machine, for running turns there. A newer keyring revision it
     * sees is kept, so an older one is never trusted again.
     */
    async session(id: string) {
      return startSession(find(read(), id))
    },

    /**
     * One Dev request to a machine this app controls (adea#315), sealed to it and answered sealed.
     * Refused here without sending anything when the machine revoked this session, or when the
     * person linked it only the other way. A machine that refuses this app's key or grant is
     * marked revoked, so the next request is refused here.
     */
    async peerDev(id: string, request: PeerDevRequest): Promise<PeerDevAnswer> {
      const current = find(read(), id)
      if (current.state === 'revoked')
        return { kind: 'refused', reason: 'revoked', code: 'DIRECT_SESSION_REVOKED' }
      if (current.direction === 'it-controls-this')
        return { kind: 'refused', reason: 'no_grant', code: 'DIRECT_ONE_WAY' }
      const markRevoked = () =>
        serial(async () => {
          const machines = read()
          const latest = machines.find((machine) => machine.id === id)
          if (!latest || latest.state === 'revoked' || !sameSession(current.record, latest.record))
            return
          write(replace(machines, { ...latest, state: 'revoked', checkedAt: now().toISOString() }))
        }).catch(() => undefined)
      return slot(id, request, async (admitted) => {
        try {
          const latest = read().find((machine) => machine.id === id)
          if (!latest || !sameSession(current.record, latest.record))
            return { kind: 'refused', reason: 'no_grant', code: 'DIRECT_SESSION_CHANGED' }
          if (latest.state === 'revoked')
            return { kind: 'refused', reason: 'revoked', code: 'DIRECT_SESSION_REVOKED' }
          const session = await sessionFor(latest)
          const answer = await session.dev(admitted)
          return { kind: 'answered' as const, status: answer.status, body: answer.body }
        } catch (error) {
          if (error instanceof DirectPairSessionRevokedError) {
            await markRevoked()
            return {
              kind: 'refused' as const,
              reason: 'revoked' as const,
              code: 'DIRECT_SESSION_REVOKED',
            }
          }
          if (error instanceof RelayDeviceError) {
            // A clear 404 is from the Direct endpoint. A missing Dev resource has a sealed reply.
            if (error.status === 404 && error.code === 'NOT_FOUND')
              return { kind: 'refused', reason: 'outdated', code: 'DIRECT_DEV_UNAVAILABLE' }
            return peerRefusalFromRelay(error.code, error.status)
          }
          if (error instanceof DirectPairError)
            return {
              kind: 'refused' as const,
              reason:
                error.code === 'DIRECT_PAIR_KEYRING_INVALID'
                  ? ('invalid' as const)
                  : ('unreachable' as const),
              code: error.code,
            }
          return {
            kind: 'refused' as const,
            reason: 'unreachable' as const,
            code: 'RELAY_UNAVAILABLE',
          }
        }
      })
    },

    /** Forgets the machine and its session keys. */
    remove(id: string): Promise<DirectMachine> {
      return serial(async () => {
        const machines = read()
        const removed = find(machines, id)
        write(machines.filter((machine) => machine.id !== id))
        devSessions.delete(id)
        return summary(removed, now().getTime())
      })
    },
  }
}

/** This app's paired machines: sealed under the device seed in the OS credential store. */
export function createDeviceDirectMachines(
  dataDir: string,
  credentialStore: VaultKeyStore,
  options: Pick<Parameters<typeof createDirectMachines>[0], 'reverseInvite'> = {}
) {
  return createDirectMachines({
    path: join(dataDir, 'pi-device', 'direct-machines.json'),
    key: () => deriveDirectMachinesKey(loadPiDeviceSeed(credentialStore)),
    ...options,
  })
}

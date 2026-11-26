// The machines this app paired directly with `adea serve --listen` and a one-time code
// (direct-client.ts). Each record holds that session's private keys, so the file is sealed with
// AES-256-GCM under a key derived from this device's seed (identity.ts), which lives in the OS
// credential store: a copied data directory opens nothing on its own.
//
// The window only ever sees `DirectMachine` summaries. Removing a machine forgets its keys here;
// the machine itself drops the session when its owner runs `adea sessions revoke`, and until then
// nobody holds the keys it would accept.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { hostname } from 'node:os'

import type {
  DirectMachine,
  DirectMachineState,
} from '../../../../../packages/types/src/dev-runtime'
import { parseDirectPairInvite } from '../../../../../packages/types/src/direct-pair'
import { writeFileDurably } from '../durable-file'
import {
  DirectPairError,
  DirectPairSessionRevokedError,
  openDirectMachineSession,
  pairDirectMachine,
  type DirectMachineRecord,
} from './direct-client'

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
  record: DirectMachineRecord
}>

const FILE_VERSION = 1
const GCM_IV_BYTES = 12
const GCM_TAG_BYTES = 16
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
  return label.length > 0 ? label : 'Adea'
}

function seal(key: Buffer, value: unknown): string {
  const iv = randomBytes(GCM_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES })
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return JSON.stringify({
    v: FILE_VERSION,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  })
}

function open(key: Buffer, text: string): unknown {
  try {
    const file = JSON.parse(text) as { v?: unknown; iv?: unknown; tag?: unknown; data?: unknown }
    if (
      file.v !== FILE_VERSION ||
      typeof file.iv !== 'string' ||
      typeof file.tag !== 'string' ||
      typeof file.data !== 'string'
    )
      throw new Error('shape')
    const iv = Buffer.from(file.iv, 'base64')
    const tag = Buffer.from(file.tag, 'base64')
    if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) throw new Error('shape')
    if (iv.toString('base64') !== file.iv || tag.toString('base64') !== file.tag)
      throw new Error('shape')
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_BYTES })
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([
      decipher.update(Buffer.from(file.data, 'base64')),
      decipher.final(),
    ])
    return JSON.parse(plain.toString('utf8'))
  } catch {
    throw new DirectMachineError('store_corrupt', 'the paired machines file cannot be read')
  }
}

function summary(stored: Stored): DirectMachine {
  return {
    id: stored.id,
    name: stored.name,
    addresses: [...stored.record.addresses],
    machineCode: stored.machineCode,
    sessionCode: stored.sessionCode,
    pairedAt: stored.pairedAt,
    state: stored.state,
    ...(stored.checkedAt ? { checkedAt: stored.checkedAt } : {}),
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
}) {
  const now = options.now ?? (() => new Date())
  const pair = options.pair ?? pairDirectMachine
  const openSession = options.openSession ?? openDirectMachineSession
  let queue: Promise<unknown> = Promise.resolve()

  /** Runs one change at a time, so two pairings cannot both write from the same snapshot. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }

  const read = (): Stored[] => {
    if (!existsSync(options.path)) return []
    const value = open(options.key(), readFileSync(options.path, 'utf8'))
    if (!Array.isArray(value))
      throw new DirectMachineError('store_corrupt', 'the paired machines file cannot be read')
    return value as Stored[]
  }
  const write = (machines: readonly Stored[]) => {
    if (machines.length === 0) {
      rmSync(options.path, { force: true })
      return
    }
    writeFileDurably(options.path, seal(options.key(), machines), {
      mode: 0o600,
      directoryMode: 0o700,
    })
  }

  return {
    list(): DirectMachine[] {
      return read().map(summary)
    },

    /** Pairs from the invite `adea pair` printed, under the name the person chose. */
    pair(input: Readonly<{ invite: string; name: string }>): Promise<DirectMachine> {
      return serial(async () => {
        const name = input.name.trim()
        if (!NAME.test(name))
          throw new DirectMachineError(
            'name_invalid',
            'a name is 1 to 32 letters, digits, dots, dashes or underscores'
          )
        const invite = parseDirectPairInvite(input.invite)
        if (!invite)
          throw new DirectMachineError(
            'invite_invalid',
            'paste the whole adea-pair: line that adea pair printed'
          )
        if (read().some((machine) => machine.name.toLowerCase() === name.toLowerCase()))
          throw new DirectMachineError('name_taken', `a paired machine is already named ${name}`)
        let result
        try {
          result = await pair({
            addresses: invite.addresses,
            code: invite.code,
            label: (options.label ?? directPairLabel)(),
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          })
        } catch (error) {
          throw pairFailure(error)
        }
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
        return summary(same ? { ...stored, id: same.id } : stored)
      })
    },

    /** Reads the machine's signed keyring: reachable, unreachable, or revoked for good. */
    check(id: string): Promise<DirectMachine> {
      return serial(async () => {
        const current = find(read(), id)
        let revision = current.record.revision
        let state: DirectMachineState
        try {
          const session = await openSession(current.record, {
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            onRevision: (next) => {
              revision = next
            },
          })
          await session.keyring()
          state = 'reachable'
        } catch (error) {
          state = error instanceof DirectPairSessionRevokedError ? 'revoked' : 'unreachable'
        }
        const machines = read()
        const latest = find(machines, id)
        const next: Stored = {
          ...latest,
          // Revoked is final: a later answer never brings the session back.
          state: latest.state === 'revoked' ? 'revoked' : state,
          checkedAt: now().toISOString(),
          record: { ...latest.record, revision: Math.max(latest.record.revision, revision) },
        }
        write(replace(machines, next))
        return summary(next)
      })
    },

    /** Forgets the machine and its session keys. */
    remove(id: string): Promise<DirectMachine> {
      return serial(async () => {
        const machines = read()
        const removed = find(machines, id)
        write(machines.filter((machine) => machine.id !== id))
        return summary(removed)
      })
    },
  }
}

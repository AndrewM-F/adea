// This machine's own provider keys: the ones Settings › Machines › Providers holds, which every
// workspace on the machine inherits. Each workspace's Pi host keeps its keys in its own vault
// (local-credentials.ts), so a machine key is copied into a workspace's vault by that workspace's
// copy run (`inheritMachineKeys`, which the window starts while the workspace's host runs), and only
// while the workspace has no key of its own for it.
//
// The file is sealed under a key from the device seed in the OS credential store (sealed-json.ts),
// so a copied data directory opens nothing. Secrets leave this module only for the loopback host's
// vault; `list` and every answer carry metadata only.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import { deriveMachineProviderKeysKey, loadPiDeviceSeed } from './identity'
import { openJson, sealJson } from './sealed-json'

/** One machine key as the window sees it: the same shape as a workspace key, never the secret. */
export type MachineProviderKey = Readonly<{
  credentialId: string
  provider: string
  connectorRef: string
  revision: number
  createdAt: string
  status: 'active'
  rotatedAt?: string
}>

/** What one workspace's vault holds of one machine key: its credential there, as last written. */
export type InheritedKey = Readonly<{
  credentialId: string
  /** The vault credential's revision this machine wrote; another one means the workspace changed it. */
  revision: number
  /** The machine key's revision that was copied. */
  keyRevision: number
  /** The workspace removed its copy: it is not copied again while the machine key stays. */
  declined?: true
}>

type StoredKey = MachineProviderKey & Readonly<{ secret: string }>

type Stored = Readonly<{
  keys: readonly StoredKey[]
  /** Workspace id → machine key id → what that workspace's vault holds of it. */
  inherited: Readonly<Record<string, Readonly<Record<string, InheritedKey>>>>
  /** Recent writes by idempotency key, so a retried request answers what the first one did. */
  recent: ReadonlyArray<
    Readonly<{ idempotencyKey: string; credentialId: string; revision: number }>
  >
}>

export class MachineKeyError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    readonly code: string
  ) {
    super(code)
  }
}

const RECENT_LIMIT = 64
const EMPTY: Stored = { keys: [], inherited: {}, recent: [] }

export type MachineProviderKeys = ReturnType<typeof createMachineProviderKeys>

export function createMachineProviderKeys(options: {
  /** The sealed file, under the app's data directory. */
  path: string
  /** The 32-byte sealing key (identity.ts `deriveMachineProviderKeysKey`). */
  key: () => Buffer
  /** A new key's id, `crd_<ULID>` like a vault credential's. */
  newId: () => string
  now?: () => number
}) {
  const now = () => new Date(options.now?.() ?? Date.now()).toISOString()
  let cache: Stored | undefined

  const read = (): Stored => {
    if (cache) return cache
    if (!existsSync(options.path)) return (cache = EMPTY)
    let value: unknown
    try {
      value = openJson(options.key(), readFileSync(options.path, 'utf8'))
    } catch {
      throw new MachineKeyError(503, 'machine_keys_unreadable')
    }
    if (!isStored(value)) throw new MachineKeyError(503, 'machine_keys_unreadable')
    return (cache = value)
  }

  const write = (next: Stored) => {
    cache = undefined
    if (next.keys.length === 0 && Object.keys(next.inherited).length === 0) {
      rmSync(options.path, { force: true })
    } else {
      writeFileDurably(options.path, sealJson(options.key(), next), {
        mode: 0o600,
        directoryMode: 0o700,
      })
    }
    cache = next
  }

  const remember = (state: Stored, idempotencyKey: string, key: StoredKey): Stored['recent'] =>
    [
      { idempotencyKey, credentialId: key.credentialId, revision: key.revision },
      ...state.recent.filter((entry) => entry.idempotencyKey !== idempotencyKey),
    ].slice(0, RECENT_LIMIT)

  const replay = (state: Stored, idempotencyKey: string): MachineProviderKey | undefined => {
    const earlier = state.recent.find((entry) => entry.idempotencyKey === idempotencyKey)
    if (!earlier) return undefined
    const key = state.keys.find((entry) => entry.credentialId === earlier.credentialId)
    return key && key.revision === earlier.revision ? metadata(key) : undefined
  }

  return {
    list(): MachineProviderKey[] {
      return read().keys.map(metadata)
    },

    create(
      input: Readonly<{
        provider: string
        connectorRef: string
        secret: string
        idempotencyKey: string
      }>
    ): MachineProviderKey {
      const state = read()
      const earlier = replay(state, input.idempotencyKey)
      if (earlier) return earlier
      if (state.keys.some((key) => key.connectorRef === input.connectorRef))
        throw new MachineKeyError(409, 'CONNECTOR_REF_IN_USE')
      const key: StoredKey = {
        credentialId: options.newId(),
        provider: input.provider,
        connectorRef: input.connectorRef,
        revision: 1,
        createdAt: now(),
        status: 'active',
        secret: input.secret,
      }
      write({
        ...state,
        keys: [...state.keys, key],
        recent: remember(state, input.idempotencyKey, key),
      })
      return metadata(key)
    },

    rotate(
      credentialId: string,
      input: Readonly<{ expectedRevision: number; secret: string; idempotencyKey: string }>
    ): MachineProviderKey {
      const state = read()
      const earlier = replay(state, input.idempotencyKey)
      if (earlier?.credentialId === credentialId) return earlier
      const current = state.keys.find((key) => key.credentialId === credentialId)
      if (!current) throw new MachineKeyError(404, 'CREDENTIAL_NOT_FOUND')
      if (current.revision !== input.expectedRevision)
        throw new MachineKeyError(409, 'REVISION_CONFLICT')
      const key: StoredKey = {
        ...current,
        revision: current.revision + 1,
        rotatedAt: now(),
        secret: input.secret,
      }
      write({
        ...state,
        keys: state.keys.map((entry) => (entry.credentialId === credentialId ? key : entry)),
        recent: remember(state, input.idempotencyKey, key),
      })
      return metadata(key)
    },

    /** Removes the key; each workspace that inherited it loses it at its next copy run. */
    revoke(credentialId: string): MachineProviderKey & Readonly<{ revokedAt: string }> {
      const state = read()
      const current = state.keys.find((key) => key.credentialId === credentialId)
      if (!current) throw new MachineKeyError(404, 'CREDENTIAL_NOT_FOUND')
      write({ ...state, keys: state.keys.filter((key) => key.credentialId !== credentialId) })
      return { ...metadata(current), revokedAt: now() }
    },

    /** Every key with its secret, for copying into a workspace's vault. Never for the window. */
    secrets(): ReadonlyArray<MachineProviderKey & Readonly<{ secret: string }>> {
      return read().keys
    },

    inherited(workspaceId: string): Readonly<Record<string, InheritedKey>> {
      return read().inherited[workspaceId] ?? {}
    },

    setInherited(workspaceId: string, entries: Readonly<Record<string, InheritedKey>>): void {
      const state = read()
      const inherited = { ...state.inherited }
      if (Object.keys(entries).length === 0) delete inherited[workspaceId]
      else inherited[workspaceId] = entries
      write({ ...state, inherited })
    },
  }
}

/** This machine's provider keys: sealed under the device seed in the OS credential store. */
export function createDeviceMachineProviderKeys(
  dataDir: string,
  credentialStore: VaultKeyStore,
  newId: () => string
): MachineProviderKeys {
  return createMachineProviderKeys({
    path: join(dataDir, 'pi-device', 'machine-provider-keys.json'),
    key: () => deriveMachineProviderKeysKey(loadPiDeviceSeed(credentialStore)),
    newId,
  })
}

function metadata(key: StoredKey | MachineProviderKey): MachineProviderKey {
  return {
    credentialId: key.credentialId,
    provider: key.provider,
    connectorRef: key.connectorRef,
    revision: key.revision,
    createdAt: key.createdAt,
    status: 'active',
    ...(key.rotatedAt ? { rotatedAt: key.rotatedAt } : {}),
  }
}

function isStored(value: unknown): value is Stored {
  if (typeof value !== 'object' || value === null) return false
  const { keys, inherited, recent } = value as Record<string, unknown>
  return (
    Array.isArray(keys) &&
    keys.every(
      (key) =>
        typeof key === 'object' &&
        key !== null &&
        typeof key.credentialId === 'string' &&
        typeof key.provider === 'string' &&
        typeof key.connectorRef === 'string' &&
        typeof key.secret === 'string' &&
        typeof key.revision === 'number' &&
        typeof key.createdAt === 'string'
    ) &&
    typeof inherited === 'object' &&
    inherited !== null &&
    Array.isArray(recent)
  )
}

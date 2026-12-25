// The workspace content key versions this device opens and seals sync entries with, newest first.
// Every device reads the wraps a manager device made for its keyring key and opens them with its
// X25519 relay key; a wrap no manager of its verified keyring signed is skipped. The genesis device
// also derives the versions it made from its own content-key root before managers, so it still
// opens them after the relay stopped keeping their wraps.
//
// Each device keeps the wraps it verified, exactly as served (signed by a manager and sealed to its
// own X25519 key; never an unwrapped key), owner-only beside its sync queue. They open its own queue
// and index when the relay cannot or will not serve them (offline, or revoked before it could
// re-send its queue), and never seal a write.
import { readFileSync, renameSync } from 'node:fs'
import { basename, join } from 'node:path'

import { unwrapSyncContentKeys, type SyncContentKey } from '@adea-ai/api-client/device-sync'
import {
  contentKeyWrapSigners,
  importContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'

import { cloudFetch } from '../../cloud-fetch'
import { writeFileDurably } from '../../durable-file'
import type { PiDeviceIdentity } from '../identity'
import type { PiDevicePairing } from '../pairing'
import {
  contentKeyStatePath,
  derivedContentKey,
  derivedContentKeyVersions,
} from '../relay-content-keys'
import { isGenesis, pinnedGenesisKey, storedRelayKeyring } from '../relay-keyring'

export type SyncContentKeysInput = Readonly<{
  cloudOrigin: string
  /** The Adea workspace (UUID), which names the route. */
  workspaceId: string
  pairing: PiDevicePairing
  identity: Pick<PiDeviceIdentity, 'contentKeySeed' | 'relaySecrets'>
  /** This device's keyring key id (`dpk_…`), which its wraps are addressed to. */
  recipientKeyId: string
  /** This device's keyring state file; the content-key state of a manager sits beside it. */
  keyringStatePath: string
  headers: () => Record<string, string>
  fetchImpl?: typeof fetch
  /** Wraps Adea already served with another read, instead of asking the route for them. */
  served?: readonly unknown[]
  /** Where this device keeps the wraps it verified (`piSyncWrapsPath`). */
  wrapsPath?: string
}>

export function piSyncWrapsPath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.wraps.json`)
}

/** The wraps kept so far, to open with; none when the file cannot be used. */
export function readContentKeyWraps(path: string): unknown[] {
  try {
    const kept = JSON.parse(readFileSync(path, 'utf8')) as { wraps?: unknown }
    return Array.isArray(kept.wraps) ? kept.wraps : []
  } catch {
    return []
  }
}

/** The wraps already kept, to add to; undefined when they are there but cannot be read now. */
function storedWraps(path: string): unknown[] | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return []
    console.warn(`[pi-device] kept content key wraps cannot be read: ${code ?? 'error'}`)
    return undefined
  }
  try {
    const kept = JSON.parse(text) as { wraps?: unknown } | null
    if (Array.isArray(kept?.wraps)) return kept.wraps
  } catch {
    // Damaged: set aside below.
  }
  const aside = `${path}.corrupt-${Date.now()}`
  renameSync(path, aside)
  console.warn(`[pi-device] kept content key wraps are damaged; moved to ${basename(aside)}`)
  return []
}

/**
 * Adds wraps to the file, never dropping one: the relay serves only the newest versions, so this
 * may be the only copy of an older one, which still opens the writes made under it. A file that
 * cannot be read is left as it is, and a damaged one is set aside.
 */
export function keepContentKeyWraps(path: string, wraps: readonly unknown[]) {
  const stored = storedWraps(path)
  if (!stored) return
  const known = new Set(stored.map((wrap) => JSON.stringify(wrap)))
  const fresh = wraps.filter((wrap) => !known.has(JSON.stringify(wrap)))
  if (fresh.length === 0) return
  writeFileDurably(path, JSON.stringify({ wraps: [...stored, ...fresh] }))
}

/**
 * Opens the wraps a manager of this device's verified keyring signed for it; skips any other. A
 * former manager's wrap opens only when made while it managed, and a current manager's wrap of a
 * version is taken over a former's; each key carries the revision by which it existed, which
 * bounds a former manager's rewraps and checkpoints (`unwrapSyncContentKeys`).
 */
async function unwrapAll(
  input: SyncContentKeysInput,
  wraps: readonly unknown[]
): Promise<{ keys: SyncContentKey[]; verified: unknown[] }> {
  const { pairing } = input
  const pinned = await pinnedGenesisKey(pairing)
  // Before this device has a verified keyring, only the pinned genesis key's wraps count.
  const keyring = await storedRelayKeyring(input.keyringStatePath, pairing)
  const signers = keyring ? contentKeyWrapSigners(keyring, pinned) : [pinned]
  return unwrapSyncContentKeys(wraps, {
    signers,
    workspaceId: pairing.controlPlaneWorkspaceId,
    recipientKeyId: input.recipientKeyId,
    encryptionPrivateKey: input.identity.relaySecrets.encryptionPrivateKey,
  })
}

/**
 * Adds the versions the genesis device derived before managers, where no wrap gave them. No wrap
 * places such a version at a revision, so a former manager's sync act under it does not count.
 */
function withDerived(
  input: SyncContentKeysInput,
  keys: readonly SyncContentKey[],
  derived: Map<number, SyncContentKey>
): Promise<SyncContentKey[]> {
  return (async () => {
    const all = new Map<number, SyncContentKey>(keys.map((key) => [key.ckv, key]))
    if (isGenesis(input.pairing)) {
      const through = derivedContentKeyVersions(contentKeyStatePath(input.keyringStatePath))
      for (let ckv = through; ckv >= 1; ckv -= 1) {
        if (all.has(ckv)) continue
        let key = derived.get(ckv)
        if (!key) {
          const { raw } = derivedContentKey(
            input.identity,
            input.pairing.controlPlaneWorkspaceId,
            ckv
          )
          try {
            key = await importContentKey(ckv, raw)
          } finally {
            raw.fill(0)
          }
          derived.set(ckv, key)
        }
        all.set(ckv, key)
      }
    }
    return [...all.values()].toSorted((left, right) => right.ckv - left.ckv)
  })()
}

/** The versions this device kept from earlier reads of its wraps, to open with only. */
export function keptSyncContentKeys(
  input: SyncContentKeysInput
): (() => Promise<readonly SyncContentKey[]>) | undefined {
  const path = input.wrapsPath
  if (!path) return
  const derived = new Map<number, SyncContentKey>()
  return async () =>
    withDerived(input, (await unwrapAll(input, readContentKeyWraps(path))).keys, derived)
}

async function fetchWraps(input: SyncContentKeysInput): Promise<readonly unknown[]> {
  const response = await cloudFetch(input.fetchImpl)(
    `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/content-keys/${encodeURIComponent(input.recipientKeyId)}`,
    { method: 'GET', headers: input.headers() }
  )
  if (!response.ok) throw new Error('SYNC_CONTENT_KEYS_UNAVAILABLE')
  const answer = (await response.json().catch(() => null)) as { wraps?: unknown } | null
  // A cut-off or foreign answer says nothing about which versions exist.
  if (!Array.isArray(answer?.wraps)) throw new Error('SYNC_CONTENT_KEYS_UNAVAILABLE')
  return answer.wraps
}

export function syncContentKeys(
  input: SyncContentKeysInput
): () => Promise<readonly SyncContentKey[]> {
  const derived = new Map<number, SyncContentKey>()
  return async () => {
    const { keys, verified } = await unwrapAll(input, input.served ?? (await fetchWraps(input)))
    if (input.wrapsPath) keepContentKeyWraps(input.wrapsPath, verified)
    return withDerived(input, keys, derived)
  }
}

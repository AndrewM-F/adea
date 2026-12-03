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
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  contentKeyWrapSigners,
  importContentKey,
  unwrapContentKey,
  type ContentKey,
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
  /** Where this device keeps the wraps it verified (`piSyncWrapsPath`). */
  wrapsPath?: string
}>

export function piSyncWrapsPath(dataDir: string, controlPlaneWorkspaceId: string): string {
  return join(dataDir, 'components', 'pi-sync', `${controlPlaneWorkspaceId}.wraps.json`)
}

function readWraps(path: string | undefined): unknown[] {
  if (!path) return []
  try {
    const kept = JSON.parse(readFileSync(path, 'utf8')) as { wraps?: unknown }
    return Array.isArray(kept.wraps) ? kept.wraps : []
  } catch {
    return []
  }
}

function keepWraps(path: string, wraps: readonly unknown[]) {
  const stored = readWraps(path)
  const known = new Set(stored.map((wrap) => JSON.stringify(wrap)))
  const fresh = wraps.filter((wrap) => !known.has(JSON.stringify(wrap)))
  if (fresh.length === 0) return
  // Every version this device was ever given stays: an old one still opens its own older writes.
  writeFileDurably(path, JSON.stringify({ wraps: [...stored, ...fresh] }))
}

/** Opens the wraps a manager of this device's verified keyring signed for it; skips any other. */
async function unwrapAll(
  input: SyncContentKeysInput,
  wraps: readonly unknown[]
): Promise<{ keys: ContentKey[]; verified: unknown[] }> {
  const { pairing } = input
  const pinned = await pinnedGenesisKey(pairing)
  // Before this device has a verified keyring, only the pinned genesis key's wraps count.
  const keyring = await storedRelayKeyring(input.keyringStatePath, pairing)
  const signers = keyring ? contentKeyWrapSigners(keyring, pinned) : [pinned]
  const keys = new Map<number, ContentKey>()
  const verified: unknown[] = []
  for (const wrap of wraps) {
    try {
      const key = await unwrapContentKey({
        wrap,
        signers,
        workspaceId: pairing.controlPlaneWorkspaceId,
        recipientKeyId: input.recipientKeyId,
        encryptionPrivateKey: input.identity.relaySecrets.encryptionPrivateKey,
      })
      keys.set(key.ckv, key)
      verified.push(wrap)
    } catch {
      // Not a manager's word for this device; never a key to seal or open with.
    }
  }
  return { keys: [...keys.values()], verified }
}

/** Adds the versions the genesis device derived before managers, where no wrap gave them. */
function withDerived(
  input: SyncContentKeysInput,
  keys: readonly ContentKey[],
  derived: Map<number, ContentKey>
): Promise<ContentKey[]> {
  return (async () => {
    const all = new Map(keys.map((key) => [key.ckv, key]))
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
): (() => Promise<readonly ContentKey[]>) | undefined {
  const path = input.wrapsPath
  if (!path) return
  const derived = new Map<number, ContentKey>()
  return async () => withDerived(input, (await unwrapAll(input, readWraps(path))).keys, derived)
}

export function syncContentKeys(input: SyncContentKeysInput): () => Promise<readonly ContentKey[]> {
  const derived = new Map<number, ContentKey>()
  return async () => {
    const response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/content-keys/${encodeURIComponent(input.recipientKeyId)}`,
      { method: 'GET', headers: input.headers() }
    )
    if (!response.ok) throw new Error('SYNC_CONTENT_KEYS_UNAVAILABLE')
    const answer = (await response.json().catch(() => null)) as { wraps?: unknown } | null
    const { keys, verified } = await unwrapAll(
      input,
      Array.isArray(answer?.wraps) ? answer.wraps : []
    )
    if (input.wrapsPath) keepWraps(input.wrapsPath, verified)
    return withDerived(input, keys, derived)
  }
}

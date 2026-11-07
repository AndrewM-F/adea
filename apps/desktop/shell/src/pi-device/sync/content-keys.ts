// The workspace content key versions this device opens and seals sync entries with, newest first.
// The primary device derives every version it made from its own content-key root, so it needs no
// network. Any other device reads the wraps the primary device made for its keyring key and opens
// them with its X25519 relay key; a wrap the pinned primary did not sign is skipped.
//
// Any other device also keeps the wraps it verified, exactly as served (signed by the primary and
// sealed to its own X25519 key; never an unwrapped key), owner-only beside its sync queue. They
// open its own queue and index when the relay cannot or will not serve them (offline, or revoked
// before it could re-send its queue), and never seal a write.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  importContentKey,
  unwrapContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import { relaySigningKeyId } from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { PiDeviceIdentity } from '../identity'
import type { PiDevicePairing } from '../pairing'
import {
  contentKeyStatePath,
  currentContentKeyVersion,
  primaryContentKey,
} from '../relay-content-keys'

export type SyncContentKeysInput = Readonly<{
  cloudOrigin: string
  /** The Adea workspace (UUID), which names the route. */
  workspaceId: string
  pairing: PiDevicePairing
  identity: Pick<PiDeviceIdentity, 'contentKeySeed' | 'relaySecrets'>
  /** This device's keyring key id (`dpk_…`), which its wraps are addressed to. */
  recipientKeyId: string
  /** The primary device's keyring state file; its content-key state sits beside it. */
  keyringStatePath: string
  headers: () => Record<string, string>
  fetchImpl?: typeof fetch
  /** Where a device other than the primary keeps the wraps it verified (`piSyncWrapsPath`). */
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
  const known = new Set(readWraps(path).map((wrap) => JSON.stringify(wrap)))
  const fresh = wraps.filter((wrap) => !known.has(JSON.stringify(wrap)))
  if (fresh.length === 0) return
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  // Every version this device was ever given stays: an old one still opens its own older writes.
  writeFileSync(temporary, JSON.stringify({ wraps: [...readWraps(path), ...fresh] }), {
    mode: 0o600,
  })
  chmodSync(temporary, 0o600)
  renameSync(temporary, path)
}

/** Opens the wraps the pinned primary signed for this device; any other wrap is skipped. */
async function unwrapAll(
  input: SyncContentKeysInput,
  wraps: readonly unknown[]
): Promise<{ keys: ContentKey[]; verified: unknown[] }> {
  const { pairing } = input
  const pinned = {
    primaryDeviceId: pairing.relay.primaryDeviceId,
    keyId: await relaySigningKeyId('device', pairing.relay.primarySigningPublicKey),
    publicKey: pairing.relay.primarySigningPublicKey,
  }
  const keys: ContentKey[] = []
  const verified: unknown[] = []
  for (const wrap of wraps) {
    try {
      keys.push(
        await unwrapContentKey({
          wrap,
          pinned,
          workspaceId: pairing.controlPlaneWorkspaceId,
          recipientKeyId: input.recipientKeyId,
          encryptionPrivateKey: input.identity.relaySecrets.encryptionPrivateKey,
        })
      )
      verified.push(wrap)
    } catch {
      // Not the pinned primary's word for this device; never a key to seal or open with.
    }
  }
  return { keys: keys.toSorted((left, right) => right.ckv - left.ckv), verified }
}

/**
 * The versions this device kept from earlier reads of its wraps, to open with only. The primary
 * device derives its keys and keeps nothing.
 */
export function keptSyncContentKeys(
  input: SyncContentKeysInput
): (() => Promise<readonly ContentKey[]>) | undefined {
  const path = input.wrapsPath
  if (!path || input.pairing.runtimeNodeRefId === input.pairing.relay.primaryDeviceId) return
  return async () => (await unwrapAll(input, readWraps(path))).keys
}

export function syncContentKeys(input: SyncContentKeysInput): () => Promise<readonly ContentKey[]> {
  const { pairing } = input
  if (pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId) {
    const derived = new Map<number, ContentKey>()
    return async () => {
      const current = currentContentKeyVersion(contentKeyStatePath(input.keyringStatePath)) ?? 0
      const keys: ContentKey[] = []
      for (let ckv = current; ckv >= 1; ckv -= 1) {
        let key = derived.get(ckv)
        if (!key) {
          const { raw } = primaryContentKey(input.identity, pairing.controlPlaneWorkspaceId, ckv)
          try {
            key = await importContentKey(ckv, raw)
          } finally {
            raw.fill(0)
          }
          derived.set(ckv, key)
        }
        keys.push(key)
      }
      return keys
    }
  }
  return async () => {
    const response = await (input.fetchImpl ?? fetch)(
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
    return keys
  }
}

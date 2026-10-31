// The workspace content key versions this device opens and seals sync entries with, newest first.
// The primary device derives every version it made from its own content-key root, so it needs no
// network. Any other device reads the wraps the primary device made for its keyring key and opens
// them with its X25519 relay key; a wrap the pinned primary did not sign is skipped.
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
}>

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
    const pinned = {
      primaryDeviceId: pairing.relay.primaryDeviceId,
      keyId: await relaySigningKeyId('device', pairing.relay.primarySigningPublicKey),
      publicKey: pairing.relay.primarySigningPublicKey,
    }
    const keys: ContentKey[] = []
    for (const wrap of Array.isArray(answer?.wraps) ? answer.wraps : []) {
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
      } catch {
        // Not the pinned primary's word for this device; never a key to seal or open with.
      }
    }
    return keys.toSorted((left, right) => right.ckv - left.ckv)
  }
}

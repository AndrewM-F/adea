// Every machine's Pi host opens the workspace content keys from the wraps a manager device made for
// this machine (control-plane pi-host `PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE`, adea-ai/adea#266),
// since any manager may start a version and only its wraps carry it. This keeps those wraps in the
// file the host reads. They are ciphertext, sealed to this machine's own relay key and signed by a
// manager, so the file is not a secret; it is the same file the synced folder keeps them in.
//
// The genesis device also wraps to itself, into that file only, the versions it derived from its
// content-key root before managers, so its host still opens them once the relay keeps only the
// newest versions.
import { readFileSync } from 'node:fs'

import { wrapContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  isKeyringManager,
  relaySigningKeyPairFromSeed,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { writeFileDurably } from '../durable-file'
import {
  contentKeyStatePath,
  derivedContentKey,
  derivedContentKeyVersions,
} from './relay-content-keys'
import {
  desktopHeaders,
  isGenesis,
  sharedContentKeyWraps,
  storedRelayKeyring,
  type KeyringInput,
} from './relay-keyring'
import { piSyncWrapsPath, syncContentKeys } from './sync/content-keys'

/** Where a machine keeps the wraps its Pi host opens. */
export function hostContentKeyWrapsPath(dataDir: string, pairing: KeyringInput['pairing']): string {
  return piSyncWrapsPath(dataDir, pairing.controlPlaneWorkspaceId)
}

/**
 * Fetches the wraps the managers made for this machine and keeps the ones a manager of its
 * verified keyring signed beside the host. Adds to the file, never removes: an older version
 * still opens older content.
 */
export async function keepHostContentKeyWraps(
  input: KeyringInput & Readonly<{ dataDir: string }>
): Promise<void> {
  const signing = await relaySigningKeyPairFromSeed(
    'device',
    input.identity.relaySecrets.signingSeed
  )
  const wrapsPath = hostContentKeyWrapsPath(input.dataDir, input.pairing)
  const served = input.contentKeyRecipient ? await sharedContentKeyWraps(input) : undefined
  await syncContentKeys({
    cloudOrigin: input.cloudOrigin,
    workspaceId: input.workspaceId,
    pairing: input.pairing,
    identity: input.identity,
    recipientKeyId: signing.keyId,
    keyringStatePath: input.statePath,
    headers: () => desktopHeaders(input),
    wrapsPath,
    ...(served ? { served } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })()
  if (isGenesis(input.pairing)) await keepDerivedWraps(input, signing, wrapsPath)
}

/** The genesis device's own wraps of the versions it derived, for versions its file lacks. */
async function keepDerivedWraps(
  input: KeyringInput,
  signing: Awaited<ReturnType<typeof relaySigningKeyPairFromSeed>>,
  wrapsPath: string
): Promise<void> {
  const through = derivedContentKeyVersions(contentKeyStatePath(input.statePath))
  if (through === 0) return
  const keyring = await storedRelayKeyring(input.statePath, input.pairing)
  // Only a manager signs a wrap others accept; a genesis that stopped managing has its wraps.
  if (!keyring || !isKeyringManager(keyring, signing.keyId)) return
  let kept: unknown[] = []
  try {
    const parsed = JSON.parse(readFileSync(wrapsPath, 'utf8')) as { wraps?: unknown }
    if (Array.isArray(parsed.wraps)) kept = parsed.wraps
  } catch {
    // No file yet.
  }
  const have = new Set(
    kept.map((wrap) => (wrap as { ckv?: unknown } | null)?.ckv).filter((ckv) => ckv !== undefined)
  )
  const fresh: unknown[] = []
  const now = input.now?.() ?? new Date()
  for (let ckv = through; ckv >= 1; ckv -= 1) {
    if (have.has(ckv)) continue
    const contentKey = derivedContentKey(input.identity, input.pairing.controlPlaneWorkspaceId, ckv)
    try {
      fresh.push(
        await wrapContentKey({
          contentKey,
          keyring,
          recipientKeyId: signing.keyId,
          signer: signing,
          now,
        })
      )
    } finally {
      contentKey.raw.fill(0)
    }
  }
  if (fresh.length > 0) writeFileDurably(wrapsPath, JSON.stringify({ wraps: [...kept, ...fresh] }))
}

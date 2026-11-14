// A Pi host on a machine that is not the workspace's primary cannot derive the workspace content
// keys: only the primary holds their root. It opens the wraps the primary made for this machine
// instead (control-plane pi-host `PI_HOST_RELAY_CONTENT_KEY_WRAPS_FILE`, adea-ai/adea#266). This
// keeps those wraps in the file the host reads. They are ciphertext, sealed to this machine's own
// relay key and signed by the pinned primary, so the file is not a secret; it is the same file the
// synced folder keeps them in.
import { relaySigningKeyPairFromSeed } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { desktopHeaders, type KeyringInput } from './relay-keyring'
import { piSyncWrapsPath, syncContentKeys } from './sync/content-keys'

/** Whether this machine's pairing names another machine as the workspace's primary. */
export function isNonPrimary(pairing: KeyringInput['pairing']): boolean {
  return pairing.runtimeNodeRefId !== pairing.relay.primaryDeviceId
}

/** Where a non-primary machine keeps the wraps its Pi host opens. */
export function hostContentKeyWrapsPath(dataDir: string, pairing: KeyringInput['pairing']): string {
  return piSyncWrapsPath(dataDir, pairing.controlPlaneWorkspaceId)
}

/**
 * Fetches the wraps the primary made for this machine and keeps the ones the pinned primary signed
 * beside the host. Adds to the file, never removes: an older version still opens older content.
 */
export async function keepHostContentKeyWraps(
  input: KeyringInput & Readonly<{ dataDir: string }>
): Promise<void> {
  if (!isNonPrimary(input.pairing)) return
  const signing = await relaySigningKeyPairFromSeed(
    'device',
    input.identity.relaySecrets.signingSeed
  )
  await syncContentKeys({
    cloudOrigin: input.cloudOrigin,
    workspaceId: input.workspaceId,
    pairing: input.pairing,
    identity: input.identity,
    recipientKeyId: signing.keyId,
    keyringStatePath: input.statePath,
    headers: () => desktopHeaders(input),
    wrapsPath: hostContentKeyWrapsPath(input.dataDir, input.pairing),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })()
}

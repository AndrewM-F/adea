// The primary device's side of the sender keyring: it signs which keys may send this workspace's
// machines a command, and publishes the newest revision through Adea, which only stores and
// forwards it. The first revision lists this device alone; approving a browser or phone session
// adds its key in a later revision. The keyring holds public keys only, so its file is not secret.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { DesktopSessionCredential } from '../dev-runtime/channel/identity'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'

export type RelayKeyringPublication = 'not_primary' | 'published' | 'kept' | 'refused'

/**
 * On the primary device, makes sure the workspace has a signed keyring that lists this device and
 * hands the newest one to Adea. Another machine does nothing: it only verifies what it receives.
 */
export async function publishPrimaryRelayKeyring(
  input: Readonly<{
    cloudOrigin: string
    shellOrigin: string
    session: DesktopSessionCredential
    workspaceId: string
    pairing: PiDevicePairing
    identity: PiDeviceIdentity
    statePath: string
    now?: () => Date
    fetchImpl?: typeof fetch
  }>
): Promise<RelayKeyringPublication> {
  const { pairing, identity } = input
  if (pairing.runtimeNodeRefId !== pairing.relay.primaryDeviceId) return 'not_primary'
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  if (primary.publicKey !== pairing.relay.primarySigningPublicKey) return 'refused'
  const pinned = {
    primaryDeviceId: pairing.relay.primaryDeviceId,
    keyId: primary.keyId,
    publicKey: primary.publicKey,
  }
  const stored = await readKeyring(input.statePath, pinned, pairing.controlPlaneWorkspaceId)
  // A keyring file that no longer verifies is never replaced by a first revision: that would
  // drop every approval and revocation it recorded.
  if (stored === 'invalid') return 'refused'
  const keyring = stored ?? (await firstKeyring(input, primary))
  if (!stored) writeKeyring(input.statePath, keyring)
  let response: Response
  try {
    response = await (input.fetchImpl ?? fetch)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring`,
      {
        method: 'PUT',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-adea-client': 'desktop',
          origin: input.shellOrigin,
          authorization: `Desktop ${input.session.credential}`,
          'x-adea-desktop-session': input.session.sessionId,
        },
        body: JSON.stringify(keyring),
      }
    )
  } catch {
    return 'refused'
  }
  // 202: no machine is connected yet; Adea keeps the keyring and hands it over on connect.
  return response.status === 202 ? 'kept' : response.ok ? 'published' : 'refused'
}

async function firstKeyring(
  input: Readonly<{ pairing: PiDevicePairing; identity: PiDeviceIdentity; now?: () => Date }>,
  primary: Awaited<ReturnType<typeof relaySigningKeyPairFromSeed>>
): Promise<AuthorizedSenderKeyring> {
  const issuedAt = (input.now?.() ?? new Date()).toISOString()
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    input.identity.relaySecrets.encryptionPrivateKey
  )
  return signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: input.pairing.controlPlaneWorkspaceId,
      revision: 1,
      issuedAt,
      primaryDeviceId: input.pairing.relay.primaryDeviceId,
      primarySigningKeyId: primary.keyId,
      entries: [
        {
          senderKeyId: primary.keyId,
          kind: 'device',
          principalId: input.pairing.relay.principalId,
          deviceId: input.pairing.runtimeNodeRefId,
          signingPublicKey: primary.publicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: encryption.publicKey,
          approvedAt: issuedAt,
        },
      ],
    },
    primary
  )
}

/** The stored keyring when it verifies against this primary key; undefined when none is stored. */
async function readKeyring(
  path: string,
  pinned: Parameters<typeof verifyAuthorizedSenderKeyring>[0]['pinned'],
  workspaceId: string
): Promise<AuthorizedSenderKeyring | 'invalid' | undefined> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'invalid'
  }
  try {
    return await verifyAuthorizedSenderKeyring({ keyring: JSON.parse(text), pinned, workspaceId })
  } catch {
    return 'invalid'
  }
}

function writeKeyring(path: string, keyring: AuthorizedSenderKeyring): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, `${JSON.stringify(keyring)}\n`, { mode: 0o600 })
}

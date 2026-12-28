// What this machine's own turns look like to the local agent (`LocalHostSession`), and the keyring
// this machine signs for itself, which a machine paired directly and its Pi host check it by.
import { hkdfSync } from 'node:crypto'

import type { createRelayDeviceCall } from '@adea-ai/api-client/relay-device-fetch'
import type { createRelayLeadClient } from '@adea-ai/api-client/relay-lead'
import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { PiDeviceIdentity } from '../pi-device/identity'
import { LOCAL_KEYRING_ISSUED_AT, LOCAL_KEYRING_REVISION } from '../pi-device/keyring-origin'
import type { PiDevicePairing } from '../pi-device/pairing'

/** The part of the running Pi host this session needs. */
export type LocalHostTarget = Readonly<{
  hostOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
}>

export type LocalHostSession = Readonly<{
  /** The Control Plane workspace the host serves, which every seal is bound to. */
  workspaceId: string
  /** The principal the host runs this machine's turns as. */
  principalId: string
  deviceId: string
  keyring: AuthorizedSenderKeyring
  call: ReturnType<typeof createRelayDeviceCall>
  lead: ReturnType<typeof createRelayLeadClient>
  /** The lead client that decides approvals, signing as the owner's session key. */
  approvals: ReturnType<typeof createRelayLeadClient>
  /**
   * The host's own content, when this machine cannot derive it: a directly paired machine's
   * content key, opened from the wraps it made for this session.
   */
  content?: NonNullable<Parameters<typeof createRelayLeadClient>[0]['content']>
}>

/**
 * The key this machine decides approvals with. The host takes an approval only from a session key
 * of the workspace owner, never from a device key, so the machine keeps one of each, derived from
 * the device's own relay secret under their own labels. It is listed in the keyring this machine's
 * primary key signs, like a browser the person approved, and sends nothing but approvals.
 */
async function localApprover(target: Pick<LocalHostTarget, 'identity'>) {
  const root = Buffer.from(target.identity.relaySecrets.signingSeed, 'base64url')
  const derive = (label: string) =>
    Buffer.from(
      hkdfSync('sha256', root, Buffer.alloc(0), `adea-local-approver:${label}`, 32)
    ).toString('base64url')
  const signing = await relaySigningKeyPairFromSeed('session', derive('signing'))
  const encryption = await relayEncryptionKeyPairFromPrivateKey(derive('encryption'))
  return { signing, encryption }
}

/**
 * The signed loopback keyring: this machine, as primary device, listing only its own keys. Its
 * revision and issue time are fixed (keyring-origin.ts), so every start signs the same bytes, and
 * they are ones the published keyring never signs, so the host never holds two different keyrings
 * at one revision and a published one is always the newer.
 */
export async function signLocalKeyring(
  target: Pick<LocalHostTarget, 'pairing' | 'identity'>
): Promise<
  Readonly<{
    keyring: AuthorizedSenderKeyring
    primary: Awaited<ReturnType<typeof relaySigningKeyPairFromSeed>>
    encryption: Awaited<ReturnType<typeof relayEncryptionKeyPairFromPrivateKey>>
    approver: Awaited<ReturnType<typeof localApprover>>
  }>
> {
  const { pairing, identity } = target
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  if (primary.publicKey !== pairing.relay.primarySigningPublicKey)
    throw new Error('LOCAL_HOST_PRIMARY_MISMATCH')
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  const approver = await localApprover(target)
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: pairing.controlPlaneWorkspaceId,
      revision: LOCAL_KEYRING_REVISION,
      issuedAt: LOCAL_KEYRING_ISSUED_AT,
      primaryDeviceId: pairing.relay.primaryDeviceId,
      primarySigningKeyId: primary.keyId,
      entries: [
        {
          senderKeyId: primary.keyId,
          kind: 'device',
          principalId: pairing.relay.principalId,
          deviceId: pairing.runtimeNodeRefId,
          signingPublicKey: primary.publicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: encryption.publicKey,
          approvedAt: LOCAL_KEYRING_ISSUED_AT,
        },
        {
          senderKeyId: approver.signing.keyId,
          kind: 'session',
          principalId: pairing.relay.principalId,
          signingPublicKey: approver.signing.publicKey,
          encryptionKeyId: approver.encryption.keyId,
          encryptionPublicKey: approver.encryption.publicKey,
          approvedAt: LOCAL_KEYRING_ISSUED_AT,
        },
      ],
    },
    primary
  )
  return { keyring, primary, encryption, approver }
}

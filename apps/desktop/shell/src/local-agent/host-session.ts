// This machine's own end of its Pi host's relay, in-process. The shell is the primary device: it
// signs commands with the device key it already holds and seals them to the host's key, so a
// conversation turn reaches the host the same way a phone's does, with no account, no network and
// no Adea. Nothing here is a second authority: the host verifies every envelope against the
// keyring this machine's primary key signed, exactly as it does for a relayed one.
import {
  createRelayDeviceCall,
  type RelayDeviceOptions,
} from '@adea-ai/api-client/relay-device-fetch'
import { createRelayLeadClient } from '@adea-ai/api-client/relay-lead'
import {
  createRelaySession,
  type RelaySessionRecord,
  type RelaySessionStore,
} from '@adea-ai/api-client/relay-session'
import {
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
  PI_DEVICE_RELAY_HOST_KEYRING_PATH,
} from '../../../../../packages/types/src/pi-device-relay'
import type { PiDeviceIdentity } from '../pi-device/identity'
import type { PiDevicePairing } from '../pi-device/pairing'

/** The first keyring revision is fixed, so every start signs the same bytes. */
const FIRST_REVISION_AT = '2026-01-01T00:00:00.000Z'

/** The part of the running Pi host this session needs. */
export type LocalHostTarget = Readonly<{
  hostOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
}>

export class LocalHostError extends Error {
  constructor(
    readonly code: 'LOCAL_HOST_KEYRING_REFUSED' | 'LOCAL_HOST_PRIMARY_MISMATCH' | 'LOCAL_HOST_DOWN'
  ) {
    super(code)
    this.name = 'LocalHostError'
  }
}

export type LocalHostSession = Readonly<{
  /** The Control Plane workspace the host serves, which every seal is bound to. */
  workspaceId: string
  /** The principal the host runs this machine's turns as. */
  principalId: string
  deviceId: string
  keyring: AuthorizedSenderKeyring
  call: ReturnType<typeof createRelayDeviceCall>
  lead: ReturnType<typeof createRelayLeadClient>
}>

function memoryStore(record: RelaySessionRecord): RelaySessionStore {
  let current = record
  return {
    load: async () => current,
    save: async (next) => {
      current = next
    },
  }
}

/** The signed first keyring: this machine, as primary device, listing only itself. */
export async function signLocalKeyring(target: LocalHostTarget): Promise<
  Readonly<{
    keyring: AuthorizedSenderKeyring
    primary: Awaited<ReturnType<typeof relaySigningKeyPairFromSeed>>
    encryption: Awaited<ReturnType<typeof relayEncryptionKeyPairFromPrivateKey>>
  }>
> {
  const { pairing, identity } = target
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  if (primary.publicKey !== pairing.relay.primarySigningPublicKey)
    throw new LocalHostError('LOCAL_HOST_PRIMARY_MISMATCH')
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: pairing.controlPlaneWorkspaceId,
      revision: 1,
      issuedAt: FIRST_REVISION_AT,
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
          approvedAt: FIRST_REVISION_AT,
        },
      ],
    },
    primary
  )
  return { keyring, primary, encryption }
}

/**
 * Opens the in-process session to this machine's Pi host. It hands the host the machine's keyring
 * (a host that already holds a newer one, such as a signed-in machine's, keeps it) and returns the
 * lead client that drives turns through the host's relay routes.
 */
export async function openLocalHostSession(
  target: LocalHostTarget,
  options: Readonly<{
    fetchImpl?: typeof fetch
    now?: () => Date
    content?: Parameters<typeof createRelayLeadClient>[0]['content']
  }> = {}
): Promise<LocalHostSession> {
  const fetchImpl = options.fetchImpl ?? fetch
  const { pairing } = target
  const { keyring, primary, encryption } = await signLocalKeyring(target)

  let response: Response
  try {
    response = await fetchImpl(new URL(PI_DEVICE_RELAY_HOST_KEYRING_PATH, target.hostOrigin), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(keyring),
      redirect: 'manual',
    })
  } catch {
    throw new LocalHostError('LOCAL_HOST_DOWN')
  }
  // 400: the host already holds a newer keyring from this same primary key; this machine's own
  // entry is in it, which is all a self-addressed command needs.
  if (!response.ok && response.status !== 400)
    throw new LocalHostError('LOCAL_HOST_KEYRING_REFUSED')

  const session = createRelaySession({
    request: () => Promise.reject(new Error('LOCAL_SESSION_HAS_NO_REMOTE')),
    workspaceId: pairing.controlPlaneWorkspaceId,
    ...(options.now ? { now: options.now } : {}),
    store: memoryStore({
      key: { keyId: primary.keyId, publicKey: primary.publicKey, privateKey: primary.privateKey },
      encryption,
      primary: {
        workspaceId: pairing.controlPlaneWorkspaceId,
        primaryDeviceId: pairing.relay.primaryDeviceId,
        keyId: primary.keyId,
        publicKey: primary.publicKey,
        revision: keyring.revision,
      },
    }),
  })
  const deviceOptions: RelayDeviceOptions = {
    session,
    keyring: () => keyring,
    post: (_path, envelope) =>
      fetchImpl(new URL(PI_DEVICE_RELAY_HOST_ENVELOPES_PATH, target.hostOrigin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
        redirect: 'manual',
      }),
    workspaceId: pairing.controlPlaneWorkspaceId,
    runtimeNodeId: pairing.runtimeNodeRefId,
    deviceId: pairing.runtimeNodeRefId,
  }
  const call = createRelayDeviceCall(deviceOptions)
  return {
    workspaceId: pairing.controlPlaneWorkspaceId,
    principalId: pairing.relay.principalId,
    deviceId: pairing.runtimeNodeRefId,
    keyring,
    call,
    lead: createRelayLeadClient({
      call,
      workspaceId: pairing.controlPlaneWorkspaceId,
      ...(options.now ? { now: () => options.now!().getTime() } : {}),
      ...(options.content ? { content: options.content } : {}),
    }),
  }
}

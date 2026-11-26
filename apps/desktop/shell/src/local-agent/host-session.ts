// This machine's own end of its Pi host's relay, in-process. The shell is the primary device: it
// signs commands with the device key it already holds and seals them to the host's key, so a
// conversation turn reaches the host the same way a phone's does, with no account, no network and
// no Adea. Nothing here is a second authority: the host verifies every envelope against the
// keyring this machine's primary key signed, exactly as it does for a relayed one.
import { hkdfSync } from 'node:crypto'

import {
  createRelayDeviceCall,
  RELAY_RATE_LIMIT_MAX_WAIT_MS,
  relayRetryAfterMs,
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
  PI_DEVICE_RELAY_TIMEOUT_MS,
} from '../../../../../packages/types/src/pi-device-relay'
import type { PiDeviceIdentity } from '../pi-device/identity'
import { LOCAL_KEYRING_ISSUED_AT, LOCAL_KEYRING_REVISION } from '../pi-device/keyring-origin'
import type { PiDevicePairing } from '../pi-device/pairing'

/** How long the loopback host may take to accept the keyring. */
export const LOCAL_HOST_KEYRING_TIMEOUT_MS = 5_000
/** How long one envelope may take on loopback: the same bound the relay gives a remote one. */
export const LOCAL_HOST_ENVELOPE_TIMEOUT_MS = PI_DEVICE_RELAY_TIMEOUT_MS

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The part of the running Pi host this session needs. */
export type LocalHostTarget = Readonly<{
  hostOrigin: string
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
}>

class LocalHostError extends Error {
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
  /** The lead client that decides approvals, signing as the owner's session key. */
  approvals: ReturnType<typeof createRelayLeadClient>
  /**
   * The host's own content, when this machine cannot derive it: a directly paired machine's
   * content key, opened from the wraps it made for this session.
   */
  content?: NonNullable<Parameters<typeof createRelayLeadClient>[0]['content']>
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
    throw new LocalHostError('LOCAL_HOST_PRIMARY_MISMATCH')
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
    /** Waits out a rate-limited keyring PUT; a timer by default. */
    sleep?: (ms: number) => Promise<void>
  }> = {}
): Promise<LocalHostSession> {
  const fetchImpl = options.fetchImpl ?? fetch
  const { pairing } = target
  const { keyring, primary, encryption, approver } = await signLocalKeyring(target)

  const putKeyring = async () => {
    try {
      return await fetchImpl(new URL(PI_DEVICE_RELAY_HOST_KEYRING_PATH, target.hostOrigin), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(keyring),
        redirect: 'manual',
        signal: AbortSignal.timeout(LOCAL_HOST_KEYRING_TIMEOUT_MS),
      })
    } catch {
      throw new LocalHostError('LOCAL_HOST_DOWN')
    }
  }
  let response = await putKeyring()
  // A rate-limited PUT is sent once more after the wait the host asks for, up to a cap; a longer
  // wait, or a second refusal, is a refusal.
  if (response.status === 429) {
    const body: unknown = await response.json().catch(() => null)
    const waitMs = relayRetryAfterMs(response.headers, body) ?? 1_000
    if (waitMs <= RELAY_RATE_LIMIT_MAX_WAIT_MS) {
      await (options.sleep ?? defaultSleep)(waitMs)
      response = await putKeyring()
    }
  }
  // 400: the host already holds a newer keyring from this same primary key: the published one, or
  // the loopback keyring of a release up to v0.124.1 (revision 2), which lists the same keys. This
  // machine's own entry is in either, which is all a self-addressed command needs.
  if (!response.ok && response.status !== 400)
    throw new LocalHostError('LOCAL_HOST_KEYRING_REFUSED')

  const post: RelayDeviceOptions['post'] = (_path, envelope) =>
    fetchImpl(new URL(PI_DEVICE_RELAY_HOST_ENVELOPES_PATH, target.hostOrigin), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
      redirect: 'manual',
      // A host that accepted the connection but stalls fails the call instead of hanging it.
      signal: AbortSignal.timeout(LOCAL_HOST_ENVELOPE_TIMEOUT_MS),
    })
  const primaryPin = {
    workspaceId: pairing.controlPlaneWorkspaceId,
    primaryDeviceId: pairing.relay.primaryDeviceId,
    keyId: primary.keyId,
    publicKey: primary.publicKey,
    revision: keyring.revision,
  }
  const sessionFor = (
    key: { keyId: string; publicKey: string; privateKey: CryptoKey },
    keys: typeof encryption
  ) =>
    createRelaySession({
      request: () => Promise.reject(new Error('LOCAL_SESSION_HAS_NO_REMOTE')),
      workspaceId: pairing.controlPlaneWorkspaceId,
      ...(options.now ? { now: options.now } : {}),
      store: memoryStore({ key, encryption: keys, primary: primaryPin }),
    })
  const callFor = (session: ReturnType<typeof sessionFor>) =>
    createRelayDeviceCall({
      session,
      keyring: () => keyring,
      post,
      workspaceId: pairing.controlPlaneWorkspaceId,
      runtimeNodeId: pairing.runtimeNodeRefId,
      deviceId: pairing.runtimeNodeRefId,
      ...(options.sleep ? { sleep: options.sleep } : {}),
    } satisfies RelayDeviceOptions)
  const leadFor = (call: ReturnType<typeof createRelayDeviceCall>) =>
    createRelayLeadClient({
      call,
      workspaceId: pairing.controlPlaneWorkspaceId,
      ...(options.now ? { now: () => options.now!().getTime() } : {}),
      ...(options.content ? { content: options.content } : {}),
    })
  const call = callFor(
    sessionFor(
      { keyId: primary.keyId, publicKey: primary.publicKey, privateKey: primary.privateKey },
      encryption
    )
  )
  const approvals = leadFor(
    callFor(
      sessionFor(
        {
          keyId: approver.signing.keyId,
          publicKey: approver.signing.publicKey,
          privateKey: approver.signing.privateKey,
        },
        approver.encryption
      )
    )
  )
  return {
    workspaceId: pairing.controlPlaneWorkspaceId,
    principalId: pairing.relay.principalId,
    deviceId: pairing.runtimeNodeRefId,
    keyring,
    call,
    lead: leadFor(call),
    approvals,
  }
}

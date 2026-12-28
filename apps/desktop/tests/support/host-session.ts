// A signed relay session to an in-process host: how a test drives the relay's routes, and how the
// engine stand-in (engine-stand-in.ts) reaches the fake host a test serves.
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
  PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
  PI_DEVICE_RELAY_HOST_KEYRING_PATH,
  PI_DEVICE_RELAY_TIMEOUT_MS,
} from '../../../../packages/types/src/pi-device-relay'
import {
  signLocalKeyring,
  type LocalHostSession,
  type LocalHostTarget,
} from '../../shell/src/local-agent/host-session'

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
  const { keyring, primary, encryption, approver } = await signLocalKeyring(target)

  const putKeyring = async () => {
    try {
      return await fetchImpl(new URL(PI_DEVICE_RELAY_HOST_KEYRING_PATH, target.hostOrigin), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(keyring),
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      })
    } catch {
      throw new Error('LOCAL_HOST_DOWN')
    }
  }
  const response = await putKeyring()
  // 400: the host already holds a newer keyring from this same primary key: the published one, or
  // the loopback keyring of a release up to v0.124.1 (revision 2), which lists the same keys. This
  // machine's own entry is in either, which is all a self-addressed command needs.
  if (!response.ok && response.status !== 400) throw new Error('LOCAL_HOST_KEYRING_REFUSED')

  const post: RelayDeviceOptions['post'] = (_path, envelope) =>
    fetchImpl(new URL(PI_DEVICE_RELAY_HOST_ENVELOPES_PATH, target.hostOrigin), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
      redirect: 'manual',
      // A host that accepted the connection but stalls fails the call instead of hanging it.
      signal: AbortSignal.timeout(PI_DEVICE_RELAY_TIMEOUT_MS),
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

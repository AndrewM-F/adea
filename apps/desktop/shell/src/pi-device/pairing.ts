// Pairs this machine as a `local_device` runtime node of one Adea workspace, with the signed-in
// desktop session, and returns what the machine's Pi host needs to serve that workspace.
//
// Pairing is idempotent by signing key: the registry recognises the same key and refreshes the
// node, so the shell pairs on every start and always holds the node's current key id, Control
// Plane workspace and Adea's current public signing key. A revoked node stays revoked; this
// machine never re-registers itself around a revocation.
import { sign } from 'node:crypto'

import { KeyringHeadSchema, type KeyringHead } from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { AdeaInstallKind } from '../../../../../packages/types/src/peer-dev'
import { cloudFetch } from '../cloud-fetch'
import type { DesktopSessionCredential } from '../dev-runtime/channel/identity'
import { hostIdFor, osMachineId, type MachineIdSource } from './host-id'
import type { PiDeviceIdentity } from './identity'

const KIND = 'local_device'
const WORKSPACE = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/
const RUNTIME_NODE_REF = /^rnr_[0-9A-HJKMNP-TV-Z]{26}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const RAW_KEY = /^[A-Za-z0-9_-]{43}$/
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/

export type PiDevicePairing = Readonly<{
  runtimeNodeId: string
  runtimeNodeRefId: string
  /** The issuer Adea names this node by; every assertion the node signs carries it. */
  assertionIssuer: string
  /** The runtime node key id of the signing key: the `kid` of every assertion this node signs. */
  keyId: string
  controlPlaneWorkspaceId: string
  /**
   * The end-to-end relay: the principal this machine acts for, and the workspace's primary device,
   * whose key signs the sender keyring. The machine pins that key the first time (relay-pin.ts).
   * `keyringHead` is the head of the keyring Adea holds (relay-keyring.ts `acceptedHead`): a
   * machine that has accepted no keyring yet trusts the chain from there, not from the genesis key
   * alone. Absent before the workspace has a keyring, and from a worker before heads.
   */
  relay: Readonly<{
    principalId: string
    primaryDeviceId: string
    primarySigningPublicKey: string
    keyringHead?: KeyringHead
  }>
}>

export class PiDevicePairingError extends Error {
  constructor(
    readonly code: 'unreachable' | 'refused' | 'revoked' | 'malformed' | 'update_required'
  ) {
    super(`PI_DEVICE_PAIRING_${code.toUpperCase()}`)
  }
}

export async function pairPiDevice(
  input: Readonly<{
    cloudOrigin: string
    shellOrigin: string
    session: DesktopSessionCredential
    workspaceId: string
    identity: PiDeviceIdentity
    displayName: string
    platform: string
    softwareVersion: string
    /** Which install pairs: Adea Desktop or Adea Server. Shown with the machine's version. */
    install?: AdeaInstallKind
    /**
     * This computer's OS machine id, hashed with the workspace id into the host id that lists every
     * install on it as one machine. Only the digest is sent. Defaults to the OS's own.
     */
    machineId?: MachineIdSource
    fetchImpl?: typeof fetch
  }>
): Promise<PiDevicePairing> {
  if (!UUID.test(input.workspaceId)) throw new PiDevicePairingError('malformed')
  const doFetch = cloudFetch(input.fetchImpl)
  const base = `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/runtime-nodes`
  const call = async (url: string, body: unknown): Promise<Record<string, unknown>> => {
    let response: Response
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-adea-client': 'desktop',
          origin: input.shellOrigin,
          authorization: `Desktop ${input.session.credential}`,
          'x-adea-desktop-session': input.session.sessionId,
        },
        body: JSON.stringify(body),
      })
    } catch {
      throw new PiDevicePairingError('unreachable')
    }
    const json: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const code = (json as { code?: unknown } | null)?.code
      throw new PiDevicePairingError(
        code === 'revoked' ? 'revoked' : code === 'update_required' ? 'update_required' : 'refused'
      )
    }
    if (!json || typeof json !== 'object') throw new PiDevicePairingError('malformed')
    return json as Record<string, unknown>
  }

  const machineId = (input.machineId ?? osMachineId)()
  const hostId = machineId ? hostIdFor(input.workspaceId, machineId) : undefined
  const opened = await call(base, { kind: KIND })
  const challenge = opened.challenge as { challengeId?: unknown; nonce?: unknown } | undefined
  if (typeof challenge?.challengeId !== 'string' || typeof challenge.nonce !== 'string')
    throw new PiDevicePairingError('malformed')
  const message = [
    'adea-runtime-node-pairing',
    'v1',
    KIND,
    input.workspaceId,
    challenge.challengeId,
    challenge.nonce,
  ].join(':')
  const paired = await call(`${base}/pair`, {
    kind: KIND,
    challengeId: challenge.challengeId,
    displayName: input.displayName,
    platform: input.platform,
    softwareVersion: input.softwareVersion,
    ...(input.install ? { trustMetadata: { install: input.install } } : {}),
    ...(hostId ? { hostId } : {}),
    keys: [
      { role: 'signing', algorithm: 'ed25519', publicKey: input.identity.signingPublicKey },
      {
        role: 'command_encryption',
        algorithm: 'x25519',
        publicKey: input.identity.encryptionPublicKey,
      },
    ],
    signature: sign(null, Buffer.from(message), input.identity.signingKey).toString('base64url'),
  })
  return readPairing(paired, input.identity.signingPublicKey)
}

/** Accepts exactly the pairing a device Pi host can serve; anything else is malformed. */
function readPairing(body: Record<string, unknown>, signingPublicKey: string): PiDevicePairing {
  const node = body.node as
    | {
        id?: unknown
        controlPlaneRuntimeNodeRefId?: unknown
        pairingState?: unknown
        keys?: Array<{ keyId?: unknown; role?: unknown; publicKey?: unknown; retiredAt?: unknown }>
      }
    | undefined
  const piHost = body.piHost as
    | {
        controlPlaneWorkspaceId?: unknown
        assertionIssuer?: unknown
        relay?: {
          principalId?: unknown
          primaryDeviceId?: unknown
          primarySigningPublicKey?: unknown
          keyringHead?: unknown
        } | null
      }
    | undefined
  if (node?.pairingState === 'revoked') throw new PiDevicePairingError('revoked')
  const key = Array.isArray(node?.keys)
    ? node.keys.find(
        (candidate) =>
          candidate?.role === 'signing' &&
          candidate.publicKey === signingPublicKey &&
          candidate.retiredAt === null
      )
    : undefined
  if (
    typeof node?.id !== 'string' ||
    node.pairingState !== 'paired' ||
    typeof node.controlPlaneRuntimeNodeRefId !== 'string' ||
    !RUNTIME_NODE_REF.test(node.controlPlaneRuntimeNodeRefId) ||
    typeof key?.keyId !== 'string' ||
    !UUID.test(key.keyId) ||
    typeof piHost?.controlPlaneWorkspaceId !== 'string' ||
    !WORKSPACE.test(piHost.controlPlaneWorkspaceId) ||
    !namesNode(piHost.assertionIssuer, node.controlPlaneRuntimeNodeRefId)
  )
    throw new PiDevicePairingError('malformed')
  const relay = piHost.relay
  if (
    typeof relay?.principalId !== 'string' ||
    !USER_PRINCIPAL.test(relay.principalId) ||
    typeof relay.primaryDeviceId !== 'string' ||
    !RUNTIME_NODE_REF.test(relay.primaryDeviceId) ||
    typeof relay.primarySigningPublicKey !== 'string' ||
    !RAW_KEY.test(relay.primarySigningPublicKey)
  )
    throw new PiDevicePairingError('malformed')
  const head =
    relay.keyringHead === undefined ? undefined : KeyringHeadSchema.safeParse(relay.keyringHead)
  if (head && !head.success) throw new PiDevicePairingError('malformed')
  return Object.freeze({
    runtimeNodeId: node.id,
    runtimeNodeRefId: node.controlPlaneRuntimeNodeRefId,
    assertionIssuer: piHost.assertionIssuer as string,
    keyId: key.keyId,
    controlPlaneWorkspaceId: piHost.controlPlaneWorkspaceId,
    relay: Object.freeze({
      principalId: relay.principalId,
      primaryDeviceId: relay.primaryDeviceId,
      primarySigningPublicKey: relay.primarySigningPublicKey,
      ...(head?.success ? { keyringHead: head.data } : {}),
    }),
  })
}

/** The node issuer is an https URL whose path is exactly this node's ref. */
function namesNode(value: unknown, runtimeNodeRefId: string): boolean {
  if (typeof value !== 'string' || value.length > 512) return false
  try {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      url.pathname === `/${runtimeNodeRefId}` &&
      !url.search &&
      !url.hash &&
      !url.username
    )
  } catch {
    return false
  }
}

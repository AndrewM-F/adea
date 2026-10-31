// The primary device's side of the sender keyring: it signs which keys may send this workspace's
// machines a command, and publishes the newest revision through Adea, which only stores and
// forwards it. The first revision lists this device alone; approving a browser or phone session
// adds its key in a later revision. The keyring holds public keys only, so its file is not secret.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  decodeBase64Url,
  relayEncryptionKeyId,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyId,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  parsePiRelaySessionApproval,
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
  type PiRelaySessionApproval,
} from '../../../../../packages/types/src/pi-device-relay'

import type { DesktopSessionCredential } from '../dev-runtime/channel/identity'
import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'
import { contentKeyStatePath, publishContentKeyWraps } from './relay-content-keys'

export type RelayKeyringPublication = 'not_primary' | 'published' | 'kept' | 'refused'

type KeyringInput = Readonly<{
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

/**
 * On the primary device, makes sure the workspace has a signed keyring that lists this device and
 * hands the newest one to Adea. Another machine does nothing: it only verifies what it receives.
 */
export async function publishPrimaryRelayKeyring(
  input: KeyringInput
): Promise<RelayKeyringPublication> {
  const current = await primaryKeyring(input)
  if (typeof current === 'string') return current
  const published = await publish(input, current.keyring)
  if (published !== 'refused') await publishContentKeys(input, current)
  return published
}

/** Wraps the workspace content key to every key in the newest keyring, rotating when needed. */
function publishContentKeys(
  input: KeyringInput,
  current: Readonly<{ primary: RelaySigningKeyPair; keyring: AuthorizedSenderKeyring }>
) {
  return publishContentKeyWraps({
    cloudOrigin: input.cloudOrigin,
    workspaceId: input.workspaceId,
    headers: desktopHeaders(input),
    identity: input.identity,
    keyring: current.keyring,
    primary: current.primary,
    statePath: contentKeyStatePath(input.statePath),
    ...(input.now ? { now: input.now } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })
}

/** What the primary device's person compares before approving a session. */
export type RelaySessionApprovalPrompt = Readonly<{
  label: string
  /** Must match the fingerprint the session shows. */
  sessionFingerprint: string
  /** The session shows this one, for its person to match against this device. */
  deviceFingerprint: string
  requestedAt: string
}>

/**
 * On the primary device, answers each session that asked to send this workspace's machines
 * commands. Only the member this device is paired to can be approved, and only after its person
 * confirmed that both fingerprints match. An approval adds the session's key in a new signed
 * revision; any other answer only removes the request.
 */
export async function answerRelaySessionApprovals(
  input: KeyringInput &
    Readonly<{ confirm: (prompt: RelaySessionApprovalPrompt) => Promise<boolean> }>
): Promise<Readonly<{ approved: number; declined: number }> | 'not_primary' | 'refused'> {
  const current = await primaryKeyring(input)
  if (typeof current === 'string') return current
  const base = `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/session-approvals`
  let listed: unknown
  try {
    const response = await (input.fetchImpl ?? fetch)(base, {
      method: 'GET',
      headers: desktopHeaders(input),
    })
    if (!response.ok) return 'refused'
    listed = await response.json()
  } catch {
    return 'refused'
  }
  const approvals = (
    Array.isArray((listed as { approvals?: unknown } | null)?.approvals)
      ? (listed as { approvals: unknown[] }).approvals
      : []
  )
    .map(parsePiRelaySessionApproval)
    .filter((approval): approval is PiRelaySessionApproval => approval !== null)
  const deviceFingerprint = await piRelayKeyFingerprint(current.primary.publicKey)
  let keyring = current.keyring
  let approved = 0
  let declined = 0
  for (const approval of approvals) {
    const senderKeyId = await relaySigningKeyId('session', approval.signingPublicKey)
    const known = keyring.entries.some((entry) => entry.senderKeyId === senderKeyId)
    const accept =
      !known &&
      approval.principalId === input.pairing.relay.principalId &&
      (await vouchesForEncryptionKey(approval)) &&
      (await input.confirm({
        label: approval.label,
        sessionFingerprint: await piRelayKeyFingerprint(approval.signingPublicKey),
        deviceFingerprint,
        requestedAt: approval.requestedAt,
      }))
    if (accept) {
      const issuedAt = (input.now?.() ?? new Date()).toISOString()
      const { signature: _signature, ...body } = keyring
      keyring = await signAuthorizedSenderKeyring(
        {
          ...body,
          revision: keyring.revision + 1,
          issuedAt,
          entries: [
            ...keyring.entries,
            {
              senderKeyId,
              kind: 'session',
              principalId: input.pairing.relay.principalId,
              signingPublicKey: approval.signingPublicKey,
              encryptionKeyId: await relayEncryptionKeyId(approval.encryptionPublicKey),
              encryptionPublicKey: approval.encryptionPublicKey,
              approvedAt: issuedAt,
            },
          ],
        },
        current.primary
      )
      // The signed revision is kept before it is published, so it is never lost or reused.
      writeKeyring(input.statePath, keyring)
      if ((await publish(input, keyring)) === 'refused') return 'refused'
      approved += 1
    } else if (!known) declined += 1
    try {
      await (input.fetchImpl ?? fetch)(`${base}/${approval.requestId}`, {
        method: 'DELETE',
        headers: desktopHeaders(input),
      })
    } catch {
      // The request expires on its own; an approved key is already in the keyring.
    }
  }
  if (approved > 0 && (await publishContentKeys(input, { ...current, keyring })) === 'refused')
    return 'refused'
  return { approved, declined }
}

/** Whether the session's signing key, the one its person compares, signed its encryption key. */
async function vouchesForEncryptionKey(approval: PiRelaySessionApproval): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      Uint8Array.from(decodeBase64Url(approval.signingPublicKey)),
      { name: 'Ed25519' },
      false,
      ['verify']
    )
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      Uint8Array.from(decodeBase64Url(approval.encryptionKeySignature)),
      piRelayEncryptionKeySigningInput(approval.signingPublicKey, approval.encryptionPublicKey)
    )
  } catch {
    return false
  }
}

/** This primary device's signing key and its stored keyring, made on first use. */
async function primaryKeyring(input: KeyringInput) {
  const { pairing, identity } = input
  if (pairing.runtimeNodeRefId !== pairing.relay.primaryDeviceId) return 'not_primary' as const
  const primary = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  if (primary.publicKey !== pairing.relay.primarySigningPublicKey) return 'refused' as const
  const pinned = {
    primaryDeviceId: pairing.relay.primaryDeviceId,
    keyId: primary.keyId,
    publicKey: primary.publicKey,
  }
  const stored = await readKeyring(input.statePath, pinned, pairing.controlPlaneWorkspaceId)
  // A keyring file that no longer verifies is never replaced by a first revision: that would
  // drop every approval and revocation it recorded.
  if (stored === 'invalid') return 'refused' as const
  const keyring = stored ?? (await firstKeyring(input, primary))
  if (!stored) writeKeyring(input.statePath, keyring)
  return { primary, keyring }
}

function desktopHeaders(input: KeyringInput): Record<string, string> {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'x-adea-client': 'desktop',
    origin: input.shellOrigin,
    authorization: `Desktop ${input.session.credential}`,
    'x-adea-desktop-session': input.session.sessionId,
  }
}

async function publish(
  input: KeyringInput,
  keyring: AuthorizedSenderKeyring
): Promise<RelayKeyringPublication> {
  let response: Response
  try {
    response = await (input.fetchImpl ?? fetch)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring`,
      { method: 'PUT', headers: desktopHeaders(input), body: JSON.stringify(keyring) }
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

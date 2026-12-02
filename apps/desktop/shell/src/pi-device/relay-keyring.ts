// The primary device's side of the sender keyring: it signs which keys may send this workspace's
// machines a command, and publishes the newest revision through Adea, which only stores and
// forwards it. The first revision lists this device alone; approving a browser or phone session, or
// another of the member's machines, adds its key in a later revision. The keyring holds public keys only, so its file is not secret.
// Its revisions start at CLOUD_KEYRING_FIRST_REVISION, above the loopback session's own keyring
// signed by the same key (keyring-origin.ts), so the two never share a revision.
import { readFileSync } from 'node:fs'

import {
  decodeBase64Url,
  encodeBase64Url,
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
  piRelayDeviceDenialSigningInput,
  verifyPiRelayDeviceDenial,
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
  type PiRelaySessionApproval,
} from '../../../../../packages/types/src/pi-device-relay'

import { cloudFetch } from '../cloud-fetch'
import type { DesktopSessionCredential } from '../dev-runtime/channel/identity'
import { writeFileDurably } from '../durable-file'
import type { PiDeviceIdentity } from './identity'
import {
  assertCloudKeyringBody,
  CLOUD_KEYRING_FIRST_REVISION,
  keyringOrigin,
} from './keyring-origin'
import type { PiDevicePairing } from './pairing'
import { contentKeyStatePath, publishContentKeyWraps } from './relay-content-keys'

export type RelayKeyringPublication = 'not_primary' | 'published' | 'kept' | 'refused'

export type KeyringInput = Readonly<{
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

/** The request another of the member's machines left for the primary device to answer. */
export type RelayDeviceApprovalRequest = Readonly<{
  requestId: string
  /** This machine shows it, for its person to match against the primary device's prompt. */
  fingerprint: string
  expiresAt: string
  denied?: true
}>

/**
 * On a machine that is not the workspace's primary device, asks the primary device to add this
 * machine's pairing key to the keyring, so it may sign to the workspace and receive content key
 * wraps. The encryption key travels signed by the signing key the primary device's person compares,
 * so Adea cannot swap it. The primary device answers in its approval queue.
 */
export async function requestRelayDeviceApproval(
  input: KeyringInput & Readonly<{ label: string; retryRequestId?: string }>
): Promise<RelayDeviceApprovalRequest | 'primary' | 'refused'> {
  const { pairing, identity } = input
  if (pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId) return 'primary'
  const signing = await deviceSigningKey(identity)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'Ed25519',
      signing.privateKey,
      piRelayEncryptionKeySigningInput(signing.publicKey, encryption.publicKey)
    )
  )
  const base = `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/session-approvals`
  let response: Response
  try {
    response = await cloudFetch(input.fetchImpl)(
      input.retryRequestId ? `${base}?retry=${encodeURIComponent(input.retryRequestId)}` : base,
      {
        method: 'POST',
        headers: desktopHeaders(input),
        body: JSON.stringify({
          label: input.label,
          signingPublicKey: signing.publicKey,
          encryptionPublicKey: encryption.publicKey,
          encryptionKeySignature: encodeBase64Url(signature),
          deviceId: pairing.runtimeNodeRefId,
        }),
      }
    )
  } catch {
    return 'refused'
  }
  if (response.status !== 201) return 'refused'
  const approval = parsePiRelaySessionApproval(await response.json().catch(() => null))
  if (
    !approval ||
    approval.encryptionPublicKey !== encryption.publicKey ||
    !ownsDeviceRequest(input, approval, signing.publicKey)
  )
    return 'refused'
  if (
    approval.denialSignature &&
    !(await verifyPiRelayDeviceDenial(
      pairing.controlPlaneWorkspaceId,
      approval,
      pairing.relay.primarySigningPublicKey
    ))
  )
    return 'refused'
  return {
    requestId: approval.requestId,
    fingerprint: await piRelayKeyFingerprint(signing.publicKey),
    expiresAt: approval.expiresAt,
    ...(approval.denialSignature ? { denied: true as const } : {}),
  }
}

function ownsDeviceRequest(
  input: KeyringInput,
  approval: PiRelaySessionApproval,
  signingPublicKey: string
) {
  return (
    approval.principalId === input.pairing.relay.principalId &&
    approval.deviceId === input.pairing.runtimeNodeRefId &&
    approval.signingPublicKey === signingPublicKey
  )
}

/**
 * Only the pinned primary's signed keyring counts as approval. An optional denial for the exact
 * pending request comes back with the same keyring read.
 */
export async function relayDeviceEnrolled(
  input: KeyringInput,
  requestId?: string
): Promise<'primary' | 'enrolled' | 'not_enrolled' | 'denied' | 'unavailable'> {
  const { pairing, identity } = input
  if (pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId) return 'primary'
  try {
    const answer = await readRelayKeyring(input, requestId)
    const keyring = await verifyRelayKeyringAnswer(input, answer?.keyring)
    const own = await deviceSigningKey(identity)
    if (
      keyring.entries.some(
        (entry) =>
          entry.kind === 'device' && entry.signingPublicKey === own.publicKey && !entry.revokedAt
      )
    )
      return 'enrolled'
    const denial = parsePiRelaySessionApproval(answer?.denial)
    if (
      requestId &&
      denial?.requestId === requestId &&
      ownsDeviceRequest(input, denial, own.publicKey) &&
      (await verifyPiRelayDeviceDenial(
        pairing.controlPlaneWorkspaceId,
        denial,
        pairing.relay.primarySigningPublicKey
      ))
    )
      return 'denied'
    return 'not_enrolled'
  } catch {
    return 'unavailable'
  }
}

/** What the primary device's person compares before approving a session or another machine. */
export type RelaySessionApprovalPrompt = Readonly<{
  workspaceId?: string
  requestId: string
  /** `device` when another of the member's machines asks, `session` for a browser or phone. */
  kind: 'device' | 'session'
  /** The member who asked, as Adea names them; the fingerprints are what prove the key. */
  memberName: string
  /** Whether the member is this device's own person. */
  isSelf: boolean
  /** `commands` also runs work on the machines; `content` only reads history. */
  access: 'commands' | 'content'
  label: string
  /** Must match the fingerprint the session or machine shows. */
  sessionFingerprint: string
  /** The session shows this one, for its person to match against this device. */
  deviceFingerprint: string
  requestedAt: string
}>

/** Only an explicit answer can produce a denial receipt. */
export type RelayApprovalDecision = true | false | 'denied'

/** A workspace member as the primary device reads them from Adea. */
type WorkspaceMember = Readonly<{ displayName: string | null; role: string; userId: string }>

/** Roles whose sessions may run work on the machines; every other member only reads history. */
const COMMAND_ROLES: ReadonlySet<string> = new Set(['owner', 'admin'])

async function workspaceMembers(input: KeyringInput): Promise<Map<string, WorkspaceMember> | null> {
  try {
    const response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/members`,
      { method: 'GET', headers: desktopHeaders(input) }
    )
    if (!response.ok) return null
    const body = (await response.json()) as { members?: unknown }
    if (!Array.isArray(body.members)) return null
    const members = new Map<string, WorkspaceMember>()
    for (const member of body.members as WorkspaceMember[])
      if (typeof member?.userId === 'string' && typeof member.role === 'string')
        members.set(`user:${member.userId}`, member)
    return members
  } catch {
    return null
  }
}

/**
 * On the primary device, answers each workspace member's session that asked for the workspace's
 * keys. A session is approved only after this device's person confirmed that both fingerprints
 * match. Sessions of members who may run work get command access; every other member's session
 * only reads history. An approval adds the session's key in a new signed revision; any other
 * answer only removes the request.
 */
export async function answerRelaySessionApprovals(
  input: KeyringInput &
    Readonly<{ confirm: (prompt: RelaySessionApprovalPrompt) => Promise<RelayApprovalDecision> }>
): Promise<Readonly<{ approved: number; declined: number }> | 'not_primary' | 'refused'> {
  const current = await primaryKeyring(input)
  if (typeof current === 'string') return current
  const base = `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/session-approvals`
  let listed: unknown
  try {
    const response = await cloudFetch(input.fetchImpl)(`${base}?members=all`, {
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
  if (approvals.length === 0) return { approved: 0, declined: 0 }
  // The roster decides only another member's request, so a round with none never reads it
  // (adea#292): the person's own sessions and machines are the usual requests.
  const others = approvals.some(
    (approval) => approval.principalId !== input.pairing.relay.principalId
  )
  const members = others ? await workspaceMembers(input) : new Map<string, WorkspaceMember>()
  if (!members) return 'refused'
  const deviceFingerprint = await piRelayKeyFingerprint(current.primary.publicKey)
  let keyring = current.keyring
  let approved = 0
  let declined = 0
  let denialRefused = false
  for (const approval of approvals) {
    const kind = approval.deviceId === undefined ? 'session' : 'device'
    const senderKeyId = await relaySigningKeyId(kind, approval.signingPublicKey)
    // A revoked key is never listed again, and a machine still listed, this one above all, is
    // never listed twice under a new key.
    const known = keyring.entries.some(
      (entry) =>
        entry.senderKeyId === senderKeyId ||
        (approval.deviceId !== undefined &&
          entry.deviceId === approval.deviceId &&
          entry.revokedAt === undefined)
    )
    const isSelf = approval.principalId === input.pairing.relay.principalId
    const member = members.get(approval.principalId)
    const access = isSelf || COMMAND_ROLES.has(member?.role ?? '') ? 'commands' : 'content'
    const decision =
      !known &&
      (isSelf || member !== undefined) &&
      (await vouchesForEncryptionKey(approval)) &&
      (await input.confirm({
        workspaceId: input.workspaceId,
        requestId: approval.requestId,
        kind,
        memberName: member?.displayName ?? (isSelf ? 'You' : 'A workspace member'),
        isSelf,
        access,
        label: approval.label,
        sessionFingerprint: await piRelayKeyFingerprint(approval.signingPublicKey),
        deviceFingerprint,
        requestedAt: approval.requestedAt,
      }))
    if (decision === true) {
      const issuedAt = (input.now?.() ?? new Date()).toISOString()
      const { signature: _signature, ...body } = keyring
      keyring = await signCloudKeyring(
        {
          ...body,
          revision: keyring.revision + 1,
          issuedAt,
          entries: [
            ...keyring.entries,
            {
              senderKeyId,
              kind,
              principalId: approval.principalId,
              ...(approval.deviceId === undefined ? {} : { deviceId: approval.deviceId }),
              signingPublicKey: approval.signingPublicKey,
              encryptionKeyId: await relayEncryptionKeyId(approval.encryptionPublicKey),
              encryptionPublicKey: approval.encryptionPublicKey,
              approvedAt: issuedAt,
              ...(access === 'content' ? { scope: 'content' as const } : {}),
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
    const explicitDeviceDenial = decision === 'denied' && approval.deviceId !== undefined
    try {
      const path = `${base}/${approval.requestId}?principal=${encodeURIComponent(approval.principalId)}`
      if (explicitDeviceDenial) {
        const signature = new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            current.primary.privateKey,
            piRelayDeviceDenialSigningInput(input.pairing.controlPlaneWorkspaceId, approval)
          )
        )
        const response = await cloudFetch(input.fetchImpl)(path, {
          method: 'PUT',
          headers: desktopHeaders(input),
          body: encodeBase64Url(signature),
        })
        if (response.ok) continue
        if (![404, 405, 501].includes(response.status)) {
          denialRefused = true
          continue
        }
        // Older workers let the primary close a request and let the requester expire its code.
      }
      await cloudFetch(input.fetchImpl)(path, {
        method: 'DELETE',
        headers: desktopHeaders(input),
      })
    } catch {
      if (explicitDeviceDenial) denialRefused = true
    }
  }
  if (approved > 0 && (await publishContentKeys(input, { ...current, keyring })) === 'refused')
    return 'refused'
  return denialRefused ? 'refused' : { approved, declined }
}

/**
 * On the primary device, revokes the session keys of anyone who left the workspace, and the
 * command access of a member whose role no longer runs work. The revision is signed and published,
 * and the content key then rotates, so a revoked key never receives a version written after it.
 */
export async function revokeDepartedMembers(
  input: KeyringInput
): Promise<Readonly<{ revoked: number }> | 'not_primary' | 'refused'> {
  const current = await primaryKeyring(input)
  if (typeof current === 'string') return current
  // Only another member's live key can be revoked here, so a keyring with none never reads the
  // roster (adea#292). A keyring that lists only this person's own keys is the usual one.
  if (
    !current.keyring.entries.some(
      (entry) =>
        entry.principalId !== input.pairing.relay.principalId &&
        entry.senderKeyId !== current.primary.keyId &&
        entry.revokedAt === undefined
    )
  )
    return { revoked: 0 }
  const members = await workspaceMembers(input)
  if (!members) return 'refused'
  return revokeSenderKeys(input, current, (entry) => {
    if (entry.principalId === input.pairing.relay.principalId) return false
    const member = members.get(entry.principalId)
    return member === undefined || (entry.scope !== 'content' && !COMMAND_ROLES.has(member.role))
  })
}

/**
 * On the primary device, revokes one approved session or machine key at once. The entry stays in the signed
 * revision marked revoked, which is what rotates the content key, so the removed session never
 * receives a version written after it.
 */
export async function revokeRelaySessionKey(
  input: KeyringInput & Readonly<{ senderKeyId: string }>
): Promise<Readonly<{ revoked: number }> | 'not_primary' | 'refused'> {
  const current = await primaryKeyring(input)
  if (typeof current === 'string') return current
  return revokeSenderKeys(input, current, (entry) => entry.senderKeyId === input.senderKeyId)
}

async function revokeSenderKeys(
  input: KeyringInput,
  current: Exclude<Awaited<ReturnType<typeof primaryKeyring>>, string>,
  revokes: (entry: AuthorizedSenderKeyring['entries'][number]) => boolean
): Promise<Readonly<{ revoked: number }> | 'refused'> {
  const revokedAt = (input.now?.() ?? new Date()).toISOString()
  let revoked = 0
  const entries = current.keyring.entries.map((entry) => {
    // The primary device's own key is the keyring's anchor and is never revoked here.
    if (entry.senderKeyId === current.primary.keyId || entry.revokedAt !== undefined) return entry
    if (!revokes(entry)) return entry
    revoked += 1
    return { ...entry, revokedAt }
  })
  if (revoked === 0) return { revoked }
  const { signature: _signature, ...body } = current.keyring
  const keyring = await signCloudKeyring(
    { ...body, revision: current.keyring.revision + 1, issuedAt: revokedAt, entries },
    current.primary
  )
  writeKeyring(input.statePath, keyring)
  if ((await publish(input, keyring)) === 'refused') return 'refused'
  if ((await publishContentKeys(input, { ...current, keyring })) === 'refused') return 'refused'
  return { revoked }
}

/**
 * The workspace keyring this machine trusts: on the primary device the one it signed and keeps,
 * elsewhere the newest one Adea stores, verified against the pinned primary device key and never
 * older than `minimumRevision`. Adea only forwards it; a keyring that does not verify is refused.
 */
export async function verifiedRelayKeyring(
  input: KeyringInput & Readonly<{ minimumRevision?: number }>
): Promise<AuthorizedSenderKeyring> {
  const { pairing } = input
  if (pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId) {
    const current = await primaryKeyring(input)
    if (typeof current === 'string') throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
    return current.keyring
  }
  return verifyRelayKeyringAnswer(input, (await readRelayKeyring(input))?.keyring)
}

async function readRelayKeyring(input: KeyringInput, requestId?: string) {
  const url = new URL(`${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring`)
  if (requestId) url.searchParams.set('approvalRequest', requestId)
  const response = await cloudFetch(input.fetchImpl)(url.toString(), {
    method: 'GET',
    headers: desktopHeaders(input),
  })
  if (!response.ok) throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
  return (await response.json().catch(() => null)) as { keyring?: unknown; denial?: unknown } | null
}

function verifyRelayKeyringAnswer(
  input: KeyringInput & Readonly<{ minimumRevision?: number }>,
  keyring: unknown
) {
  const { pairing } = input
  return relaySigningKeyId('device', pairing.relay.primarySigningPublicKey).then((keyId) =>
    verifyAuthorizedSenderKeyring({
      keyring,
      pinned: {
        primaryDeviceId: pairing.relay.primaryDeviceId,
        keyId,
        publicKey: pairing.relay.primarySigningPublicKey,
      },
      workspaceId: pairing.controlPlaneWorkspaceId,
      ...(input.minimumRevision === undefined ? {} : { minimumRevision: input.minimumRevision }),
    })
  )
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

/**
 * On the primary device, this machine's fingerprint when the keyring it signed and keeps already
 * holds the person's own session key with `sessionFingerprint`, live and with command access;
 * null otherwise, and on any other machine. The desktop window reads it after a restart: its
 * session may have been approved before the window pinned the main machine, and an approved key
 * is never asked about again.
 */
export async function approvedOwnSessionPrimary(
  input: KeyringInput,
  sessionFingerprint: string
): Promise<string | null> {
  const current = await primaryKeyring(input)
  if (typeof current === 'string') return null
  for (const entry of current.keyring.entries) {
    if (
      entry.kind !== 'session' ||
      entry.principalId !== input.pairing.relay.principalId ||
      entry.revokedAt !== undefined ||
      entry.scope === 'content'
    )
      continue
    if ((await piRelayKeyFingerprint(entry.signingPublicKey)) === sessionFingerprint)
      return piRelayKeyFingerprint(current.primary.publicKey)
  }
  return null
}

// The device signing key, derived once per identity (its secrets object is frozen and kept for the
// life of the identity).
const deviceSigningKeys = new WeakMap<object, Promise<RelaySigningKeyPair>>()

function deviceSigningKey(identity: PiDeviceIdentity): Promise<RelaySigningKeyPair> {
  let key = deviceSigningKeys.get(identity.relaySecrets)
  if (!key) {
    key = relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    // A failed derivation is not kept, so the next call tries again.
    key.catch(() => deviceSigningKeys.delete(identity.relaySecrets))
    deviceSigningKeys.set(identity.relaySecrets, key)
  }
  return key
}

/** This primary device's signing key and its stored keyring, made on first use. */
export async function primaryKeyring(input: KeyringInput) {
  const { pairing, identity } = input
  if (pairing.runtimeNodeRefId !== pairing.relay.primaryDeviceId) return 'not_primary' as const
  const primary = await deviceSigningKey(identity)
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
  if (stored && stored.revision >= CLOUD_KEYRING_FIRST_REVISION) return { primary, keyring: stored }
  const keyring = stored
    ? await carriedForward(stored, primary, input.now)
    : await firstKeyring(input, primary)
  writeKeyring(input.statePath, keyring)
  return { primary, keyring }
}

/** Signs a revision of the published keyring, never one the loopback session's keyring uses. */
function signCloudKeyring(
  body: Parameters<typeof signAuthorizedSenderKeyring>[0],
  primary: RelaySigningKeyPair
): Promise<AuthorizedSenderKeyring> {
  assertCloudKeyringBody(body)
  return signAuthorizedSenderKeyring(body, primary)
}

/**
 * A keyring a release before keyring-origin.ts stored below CLOUD_KEYRING_FIRST_REVISION, signed
 * again at that revision with the same entries. Its issue time is kept, so a second call signs the
 * same bytes and two concurrent callers never publish different keyrings at one revision.
 */
function carriedForward(
  stored: AuthorizedSenderKeyring,
  primary: RelaySigningKeyPair,
  now: (() => Date) | undefined
): Promise<AuthorizedSenderKeyring> {
  const { signature: _signature, ...body } = stored
  const issuedAt =
    keyringOrigin(stored) === 'cloud' ? stored.issuedAt : (now?.() ?? new Date()).toISOString()
  return signCloudKeyring({ ...body, revision: CLOUD_KEYRING_FIRST_REVISION, issuedAt }, primary)
}

/** The signed-in desktop's headers for Adea's workspace routes. */
export function desktopHeaders(
  input: Pick<KeyringInput, 'shellOrigin' | 'session'>
): Record<string, string> {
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
    response = await cloudFetch(input.fetchImpl)(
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
  return signCloudKeyring(
    {
      keyringVersion: 1,
      workspaceId: input.pairing.controlPlaneWorkspaceId,
      revision: CLOUD_KEYRING_FIRST_REVISION,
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

/**
 * The stored keyring when it verifies against this primary key; undefined when none is stored.
 * When the file is damaged or gone but the last-good copy beside it verifies, that copy is used
 * and the file is restored from it, so a damaged file never wedges the primary device.
 */
async function readKeyring(
  path: string,
  pinned: Parameters<typeof verifyAuthorizedSenderKeyring>[0]['pinned'],
  workspaceId: string
): Promise<AuthorizedSenderKeyring | 'invalid' | undefined> {
  const stored = await readKeyringFile(path, pinned, workspaceId)
  if (typeof stored === 'object') return stored
  const backup = await readKeyringFile(keyringBackupPath(path), pinned, workspaceId)
  if (typeof backup !== 'object') return stored
  console.warn(`[pi-device] relay keyring ${stored ?? 'missing'}; restored the last good copy`)
  writeFileDurably(path, `${JSON.stringify(backup)}\n`)
  return backup
}

async function readKeyringFile(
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
  // Verification is a pure function of the text, the pinned key and the workspace, so the same
  // file text proven against the same key is not verified again (each call used to check the
  // signature and hash every entry's key). Any change to the file is a different text.
  const proven = verifiedKeyringFiles.get(path)
  if (
    proven?.text === text &&
    proven.workspaceId === workspaceId &&
    proven.pinned.primaryDeviceId === pinned.primaryDeviceId &&
    proven.pinned.keyId === pinned.keyId &&
    proven.pinned.publicKey === pinned.publicKey
  )
    return structuredClone(proven.keyring)
  try {
    const keyring = await verifyAuthorizedSenderKeyring({
      keyring: JSON.parse(text),
      pinned,
      workspaceId,
    })
    verifiedKeyringFiles.set(path, {
      text,
      workspaceId,
      pinned: { ...pinned },
      keyring: structuredClone(keyring),
    })
    return keyring
  } catch {
    return 'invalid'
  }
}

/** The last file text each keyring path verified with, by path (one per workspace on a device). */
const verifiedKeyringFiles = new Map<
  string,
  Readonly<{
    text: string
    workspaceId: string
    pinned: Parameters<typeof verifyAuthorizedSenderKeyring>[0]['pinned']
    keyring: AuthorizedSenderKeyring
  }>
>()

/** The last-good copy of the keyring file. */
export function keyringBackupPath(path: string): string {
  return `${path}.bak`
}

/**
 * Keeps a signed revision: the last-good copy first, then the file, each written atomically. The
 * copy is therefore never older than the file, and is only read when the file is damaged or gone.
 */
function writeKeyring(path: string, keyring: AuthorizedSenderKeyring): void {
  const text = `${JSON.stringify(keyring)}\n`
  writeFileDurably(keyringBackupPath(path), text)
  writeFileDurably(path, text)
}

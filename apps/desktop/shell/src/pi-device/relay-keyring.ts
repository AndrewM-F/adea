// The manager devices' side of the sender keyring: any of them signs which keys may send this
// workspace's machines a command, and publishes the newest revision through Adea, which verifies,
// stores and forwards it. The genesis device (the first to pair, which every machine pins) signs
// the first revision, listing itself alone. Approving a browser or phone session, or another of
// the member's machines, adds its key in a later revision. A device manages only when a manager
// makes it one; the genesis device asks its person once which of their machines manage beside it,
// so the owner never depends on one device. Any manager approves, revokes, and makes another
// device a manager or stops it managing; the keyring's manager certificates prove each one back to
// the genesis key. Each device also keeps the head of the newest keyring it accepted (version,
// revision, digest, last manager certificate and every revocation, `<keyring>.head.json`), and
// takes only a keyring that extends it, so neither Adea nor a removed manager can roll it back or
// fork it. The keyring holds public keys only, so its file is not secret. Its revisions start at CLOUD_KEYRING_FIRST_REVISION, above
// the loopback session's own keyring (keyring-origin.ts), so the two never share a revision.
import { existsSync, readFileSync } from 'node:fs'

import {
  appendManagerCertificate,
  certifyKeyringManagers,
  decodeBase64Url,
  encodeBase64Url,
  isKeyringManager,
  keyringDigest,
  keyringGenesis,
  keyringHead,
  KeyringHeadSchema,
  keyringManagers,
  relayEncryptionKeyId,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyId,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyringPath,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type AuthorizedSenderKeyringBody,
  type KeyringHead,
  type KeyringManager,
  type ManagedSenderKeyringBody,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { isReleaseVersion, versionLessThan } from '@adea-ai/app-framework/release-version'

import {
  KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION,
  KEYRING_V2_MINIMUM_SOFTWARE_VERSION,
  isPiRelayRecoveryDeviceId,
  parsePiRelayApprovers,
  parsePiRelaySessionApproval,
  piRelayDeviceDenialSigningInput,
  verifyPiRelayDeviceDenial,
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
  parsePiDeviceOctyHost,
  type PiDeviceOctyHost,
  type PiRelayApprover,
  type PiRelaySessionApproval,
  type RelayKeyAccess,
  relayKeyAccess,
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

export type RelayKeyringPublication = 'not_manager' | 'published' | 'kept' | 'refused'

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
  /**
   * Told which step refused a keyring operation, as a short code such as `list_http_403` or
   * `genesis_key_changed`, so the shell's log says why an approval round was refused (adea#454).
   */
  onRefused?: (step: string) => void
  /**
   * A plain keyring read may answer from another plain read of the same workspace and session made
   * in the last `RELAY_KEYRING_SHARE_MS` (the shell's minute loops set it; see there).
   */
  shareKeyringReads?: boolean
  /**
   * This device's keyring key id (`dpk_…`): a plain keyring read then also asks for the content key
   * wraps addressed to it, which {@link sharedContentKeyWraps} hands to the round that shares it.
   */
  contentKeyRecipient?: string
}>

/** Reports the refusing step, then refuses. */
function refusedAt(input: Pick<KeyringInput, 'onRefused'>, step: string): 'refused' {
  input.onRefused?.(step)
  return 'refused'
}

/** A manager's signing key and the newest keyring it manages. */
export type Managed = Readonly<{ signer: RelaySigningKeyPair; keyring: AuthorizedSenderKeyring }>

/**
 * On a manager device, makes sure the workspace has a signed keyring and hands the newest one to
 * Adea, then wraps the content key to any key that lacks it. The genesis device signs the first
 * revision. A device that does not manage the keyring does nothing: it only verifies what it gets.
 */
export async function publishManagedRelayKeyring(
  input: KeyringInput
): Promise<RelayKeyringPublication> {
  const current = await managedKeyring(input)
  if (typeof current === 'string') return current
  const answer = await publish(input, current.keyring)
  if (answer === 'refused') return answer
  await publishContentKeys(input, current)
  return answer === 'kept' ? 'kept' : 'published'
}

/** Wraps the workspace content key to every key in the newest keyring, rotating when needed. */
export async function publishContentKeys(input: KeyringInput, current: Managed) {
  return publishContentKeyWraps({
    cloudOrigin: input.cloudOrigin,
    workspaceId: input.workspaceId,
    headers: desktopHeaders(input),
    identity: input.identity,
    keyring: current.keyring,
    signer: current.signer,
    pinned: await pinnedGenesisKey(input.pairing),
    statePath: contentKeyStatePath(input.statePath),
    ...(input.now ? { now: input.now } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  })
}

/** The request another of the member's machines left for the manager devices to answer. */
export type RelayDeviceApprovalRequest = Readonly<{
  requestId: string
  /** This machine shows it, for its person to match against the prompt on a manager device. */
  fingerprint: string
  expiresAt: string
  denied?: true
}>

/**
 * On a machine that does not manage the keyring, asks the manager devices to add this machine's
 * pairing key to the keyring, so it may sign to the workspace and receive content key wraps. The
 * encryption key travels signed by the signing key the approving person compares, so Adea cannot
 * swap it. Every manager device shows the request; the first to answer decides.
 */
export async function requestRelayDeviceApproval(
  input: KeyringInput & Readonly<{ label: string; retryRequestId?: string }>
): Promise<RelayDeviceApprovalRequest | 'manager' | 'refused'> {
  const { pairing, identity } = input
  if (isGenesis(pairing)) return 'manager'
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
  if (approval.denialSignature && !(await deniedByManager(input, approval))) return 'refused'
  return {
    requestId: approval.requestId,
    fingerprint: await piRelayKeyFingerprint(signing.publicKey),
    expiresAt: approval.expiresAt,
    ...(approval.denialSignature ? { denied: true as const } : {}),
  }
}

/**
 * The devices that can approve this machine or session now, by the names the person gave them, so
 * a waiting machine can say where to look. Empty when Adea cannot say.
 */
export async function relayApprovers(input: KeyringInput): Promise<PiRelayApprover[]> {
  try {
    const response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring?approvers=1`,
      { method: 'GET', headers: desktopHeaders(input) }
    )
    if (!response.ok) return []
    return parsePiRelayApprovers(await response.json().catch(() => null)).filter(
      (approver) => approver.deviceId !== input.pairing.runtimeNodeRefId
    )
  } catch {
    return []
  }
}

/**
 * Whether the workspace's devices seal the names they write: every machine in it opens them, as
 * Adea says. A server without a relay or from before sealed names says no.
 */
export async function workspaceSealsNames(input: KeyringInput): Promise<boolean> {
  const response = await cloudFetch(input.fetchImpl)(
    `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring?approvers=1`,
    { method: 'GET', headers: desktopHeaders(input) }
  )
  const answer = (await response.json().catch(() => null)) as {
    code?: unknown
    sealedNames?: unknown
  } | null
  // Null says Adea cannot tell now; no answer at all is a server from before sealed names.
  if (response.ok && answer && answer.sealedNames !== null) return answer.sealedNames === true
  if (response.status === 404 || answer?.code === 'relay_not_configured') return false
  throw new Error('RELAY_KEYRING_UNAVAILABLE')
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

/** Whether a manager of the verified keyring (the genesis key, before one) signed this denial. */
async function deniedByManager(
  input: KeyringInput,
  denial: PiRelaySessionApproval,
  keyring?: AuthorizedSenderKeyring
): Promise<boolean> {
  let managers: string[] = [input.pairing.relay.primarySigningPublicKey]
  try {
    const verified = keyring ?? (await verifiedRelayKeyring(input))
    managers = keyringManagers(verified).map((manager) => manager.signingPublicKey)
  } catch {
    // No keyring yet: only the genesis device can have answered.
  }
  return verifyPiRelayDeviceDenial(input.pairing.controlPlaneWorkspaceId, denial, managers)
}

/**
 * Only a manager-signed keyring counts as approval. An optional denial for the exact pending
 * request comes back with the same keyring read.
 */
export async function relayDeviceEnrolled(
  input: KeyringInput,
  requestId?: string
): Promise<'manager' | 'enrolled' | 'not_enrolled' | 'denied' | 'unavailable'> {
  const { pairing, identity } = input
  if (isGenesis(pairing)) return 'manager'
  try {
    const answer = await readRelayKeyring(input, requestId)
    const keyring = await verifyRelayKeyringAnswer(input, answer?.keyring)
    const own = await deviceSigningKey(identity)
    if (isKeyringManager(keyring, own.keyId)) return 'manager'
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
      (await deniedByManager(input, denial, keyring))
    )
      return 'denied'
    return 'not_enrolled'
  } catch {
    return 'unavailable'
  }
}

/** What a manager device's person compares before approving a session or another machine. */
export type RelaySessionApprovalPrompt = Readonly<{
  workspaceId?: string
  requestId: string
  /**
   * `device` when another of the member's machines asks, `session` for a browser or phone, and
   * `control` when a device or session the keyring lists first sends this machine a command
   * (account-control-gate.ts): approving lets it control this machine.
   */
  kind: 'device' | 'session' | 'control'
  /** The member who asked, as Adea names them; the fingerprints are what prove the key. */
  memberName: string
  /** Whether the member is this device's own person. */
  isSelf: boolean
  /**
   * `commands` runs work on the workspace's machines; `own` only on machines the asking member
   * paired (a machine approved with it works only for them); `content` only reads history.
   */
  access: RelayKeyAccess
  label: string
  /** Must match the fingerprint the session or machine shows. */
  sessionFingerprint: string
  /**
   * The workspace key's fingerprint (its genesis key, which every session pins), for the session
   * to match against this device.
   */
  deviceFingerprint: string
  requestedAt: string
}>

/** Only an explicit answer can produce a denial receipt. */
export type RelayApprovalDecision = true | false | 'denied'

/** A workspace member as a manager device reads them from Adea. */
type WorkspaceMember = Readonly<{ displayName: string | null; role: string; userId: string }>

/** Roles whose keys may run work on any machine; every other member's only on their own machines. */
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

/** While a question waits, how often it is checked against what Adea still lists. */
const RELAY_APPROVAL_RECHECK_MS = 30_000

/** The requests for the workspace's keys that wait on a manager, or the step that failed. */
async function listSessionApprovals(
  input: KeyringInput
): Promise<readonly PiRelaySessionApproval[] | string> {
  let listed: unknown
  try {
    const response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/session-approvals?members=all`,
      { method: 'GET', headers: desktopHeaders(input) }
    )
    if (!response.ok) return `list_http_${response.status}`
    listed = await response.json()
  } catch {
    return 'list_unreachable'
  }
  return (
    Array.isArray((listed as { approvals?: unknown } | null)?.approvals)
      ? (listed as { approvals: unknown[] }).approvals
      : []
  )
    .map(parsePiRelaySessionApproval)
    .filter((approval): approval is PiRelaySessionApproval => approval !== null)
}

/**
 * On every manager device, answers each workspace member's session or machine that asked for the
 * workspace's keys. Every manager sees the same requests; the first answer wins, and the request is
 * then gone for the others, also while one of them is asking its person. A key is approved only
 * after this device's person confirmed that both fingerprints match. Keys of members who may run
 * work get command access. Every other member's session commands only machines they paired, and
 * their machine takes work only from them (adea#503). While a live machine runs a release that
 * cannot read that limit, such a session only reads history and such a machine is denied without
 * asking. Approving never makes a manager. An approval adds the key in a new signed
 * revision; any other answer only removes the request. Once `signal` aborts (this machine's relay stopped) nothing more is asked or removed: the
 * requests wait for another manager, or for this one's next start.
 */
export async function answerRelaySessionApprovals(
  input: KeyringInput &
    Readonly<{
      confirm: (
        prompt: RelaySessionApprovalPrompt,
        withdrawn: AbortSignal
      ) => Promise<RelayApprovalDecision>
      signal?: AbortSignal
      recheckMs?: number
    }>
): Promise<Readonly<{ approved: number; declined: number }> | 'not_manager' | 'refused'> {
  const base = `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/session-approvals`
  const approvals = await listSessionApprovals(input)
  if (typeof approvals === 'string') return refusedAt(input, approvals)
  // An idle round reads nothing more: neither the keyring nor the roster (adea#292).
  if (approvals.length === 0) return { approved: 0, declined: 0 }
  let current = await managedKeyring(input)
  if (typeof current === 'string') return current
  // The roster decides only another member's request, so a round with none never reads it
  // (adea#292): the person's own sessions and machines are the usual requests.
  const others = approvals.some(
    (approval) => approval.principalId !== input.pairing.relay.principalId
  )
  const members = others ? await workspaceMembers(input) : new Map<string, WorkspaceMember>()
  if (!members) return refusedAt(input, 'members_unreadable')
  const deviceFingerprint = await piRelayKeyFingerprint(input.pairing.relay.primarySigningPublicKey)
  // Whether every live machine reads a key limited to its own person's machines. Read once a round,
  // only when a member without a command role asks.
  let ownScopeReads: Promise<boolean> | undefined
  const readsOwnScope = async (keyring: AuthorizedSenderKeyring, askingDeviceId?: string) =>
    (
      await relayKeyringOutdatedDevices(
        input,
        keyring,
        KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION,
        askingDeviceId
      )
    ).length === 0
  let approved = 0
  let declined = 0
  let denialRefused = false
  let outdated = false
  /** Asks the person, until they answer, the request is no longer listed or the relay stops. */
  const ask = async (prompt: RelaySessionApprovalPrompt) => {
    const gone = new AbortController()
    const recheck = setInterval(() => {
      void listSessionApprovals(input).then((listed) => {
        // A list that could not be read says nothing.
        if (typeof listed !== 'string' && !listed.some((one) => one.requestId === prompt.requestId))
          gone.abort()
      })
    }, input.recheckMs ?? RELAY_APPROVAL_RECHECK_MS)
    const withdrawn = input.signal ? AbortSignal.any([input.signal, gone.signal]) : gone.signal
    try {
      const decision = await input.confirm(prompt, withdrawn)
      return decision === false && withdrawn.aborted ? 'withdrawn' : decision
    } finally {
      clearInterval(recheck)
    }
  }
  for (const approval of approvals) {
    if (input.signal?.aborted) break
    const kind = approval.deviceId === undefined ? 'session' : 'device'
    const senderKeyId = await relaySigningKeyId(kind, approval.signingPublicKey)
    const isSelf = approval.principalId === input.pairing.relay.principalId
    const member = members.get(approval.principalId)
    let access: RelayKeyAccess = 'commands'
    if (!isSelf && !COMMAND_ROLES.has(member?.role ?? '')) {
      const reads =
        approval.deviceId === undefined
          ? await (ownScopeReads ??= readsOwnScope(current.keyring))
          : await readsOwnScope(current.keyring, approval.deviceId)
      access = reads ? 'own' : 'content'
    }
    // A session approved with less than its person may have now: approving it again, by a person
    // here, lifts that limit from the same key.
    const widens = (entry: AuthorizedSenderKey) =>
      kind === 'session' &&
      entry.senderKeyId === senderKeyId &&
      entry.principalId === approval.principalId &&
      entry.revokedAt === undefined &&
      ((entry.scope === 'content' && access !== 'content') ||
        (entry.scope === 'own' && access === 'commands'))
    const known = (keyring: AuthorizedSenderKeyring) =>
      // A revoked key is never listed again, and a machine still listed, this one above all, is
      // never listed twice under a new key.
      keyring.entries.some(
        (entry) =>
          (entry.senderKeyId === senderKeyId && !widens(entry)) ||
          (approval.deviceId !== undefined &&
            entry.deviceId === approval.deviceId &&
            entry.revokedAt === undefined)
      )
    // A key limited to its person's machines makes a keyring an older release refuses whole, so
    // nothing may put the two together. Read again on whatever another manager published meanwhile.
    const readable = async (keyring: AuthorizedSenderKeyring) =>
      (access !== 'own' &&
        (approval.deviceId === undefined ||
          !keyring.entries.some((entry) => entry.scope === 'own'))) ||
      readsOwnScope(keyring, approval.deviceId)
    const wasKnown = known(current.keyring)
    // It waits, still listed, until that machine is updated.
    if (!wasKnown && access === 'commands' && !(await readable(current.keyring))) {
      outdated = true
      continue
    }
    // A machine's key is never limited to content, so while the keyring cannot say `own` a member's
    // machine has no entry this device could sign. It is denied without a prompt: approving it
    // could only fail, and would keep every other request waiting behind it.
    const unsignable = approval.deviceId !== undefined && access === 'content'
    const decision =
      !wasKnown &&
      (isSelf || member !== undefined) &&
      (await vouchesForEncryptionKey(approval)) &&
      (unsignable
        ? 'denied'
        : await ask({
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
    // Withdrawn, not declined.
    if (decision === 'withdrawn') continue
    if (decision === true) {
      const encryptionKeyId = await relayEncryptionKeyId(approval.encryptionPublicKey)
      let held = false
      const committed = await commitKeyringChange(input, current, async (keyring, issuedAt) => {
        // Another manager approved it meanwhile: nothing more to sign.
        if (known(keyring)) return null
        held = !(await readable(keyring))
        if (held) return null
        const entry: AuthorizedSenderKey = {
          senderKeyId,
          kind,
          principalId: approval.principalId,
          ...(approval.deviceId === undefined ? {} : { deviceId: approval.deviceId }),
          signingPublicKey: approval.signingPublicKey,
          encryptionKeyId,
          encryptionPublicKey: approval.encryptionPublicKey,
          approvedAt: issuedAt,
          ...(access === 'commands' ? {} : { scope: access }),
        }
        // Approving never makes a manager: only a manager's explicit choice does.
        return { entries: [...keyring.entries.filter((old) => !widens(old)), entry] }
      })
      if (committed === 'refused' || committed === 'not_manager')
        return refusedAt(input, `commit_${committed}`)
      current = committed
      // Nothing was signed: the request stays listed, and the next round decides it again.
      if (held) {
        outdated = true
        continue
      }
      approved += 1
    } else if (!wasKnown) declined += 1
    const explicitDeviceDenial = decision === 'denied' && approval.deviceId !== undefined
    try {
      const path = `${base}/${approval.requestId}?principal=${encodeURIComponent(approval.principalId)}`
      if (explicitDeviceDenial) {
        const signature = new Uint8Array(
          await crypto.subtle.sign(
            'Ed25519',
            current.signer.privateKey,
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
        // Older workers let a manager close a request and let the requester expire its code.
      }
      await cloudFetch(input.fetchImpl)(path, {
        method: 'DELETE',
        headers: desktopHeaders(input),
      })
    } catch {
      if (explicitDeviceDenial) denialRefused = true
    }
  }
  if (approved > 0 && (await publishContentKeys(input, current)) === 'refused')
    return refusedAt(input, 'publish_content_keys')
  if (denialRefused) return refusedAt(input, 'device_denial')
  // Logged by its name, so whoever looks for the waiting request learns it needs an update first.
  return outdated ? refusedAt(input, 'machine_outdated') : { approved, declined }
}

/** Whether the entry's access fits its person's role: a limited key fits any member. */
function mayCommand(
  entry: AuthorizedSenderKey,
  members: ReadonlyMap<string, WorkspaceMember>
): boolean {
  return entry.scope !== undefined || COMMAND_ROLES.has(members.get(entry.principalId)?.role ?? '')
}

/**
 * On a manager device, revokes every key of anyone who left the workspace, and limits those of a
 * member whose role no longer runs work to that person's own machines (adea#503): their browsers
 * and machines go on for them alone. A machine's key comes from the machine and is never listed
 * again once revoked, so it is revoked only while a live machine runs a release that cannot read
 * the limit. The revision is signed and published. After a revocation the content key rotates, so
 * a revoked key never receives a version written after it.
 */
export async function revokeDepartedMembers(
  input: KeyringInput
): Promise<Readonly<{ revoked: number }> | 'not_manager' | 'refused'> {
  const current = await managedKeyring(input)
  if (typeof current === 'string') return current
  // Only another member's live key can be revoked here, so a keyring with none never reads the
  // roster (adea#292). A keyring that lists only this person's own keys is the usual one.
  if (
    !current.keyring.entries.some(
      (entry) =>
        entry.principalId !== input.pairing.relay.principalId && entry.revokedAt === undefined
    )
  )
    return { revoked: 0 }
  const members = await workspaceMembers(input)
  if (!members) return 'refused'
  return changeSenderKeys(input, current, async (keyring) => {
    const limits =
      keyring.entries.some(
        (entry) =>
          entry.principalId !== input.pairing.relay.principalId &&
          entry.revokedAt === undefined &&
          members.has(entry.principalId) &&
          !mayCommand(entry, members)
      ) &&
      (
        await relayKeyringOutdatedDevices(
          input,
          keyring,
          KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION
        )
      ).length === 0
    return (entry) => {
      if (entry.principalId === input.pairing.relay.principalId) return undefined
      if (!members.has(entry.principalId)) return 'revoke'
      if (mayCommand(entry, members)) return undefined
      return limits ? 'limit' : 'revoke'
    }
  })
}

/**
 * On a manager device, revokes one approved session or machine key at once. The entry stays in the
 * signed revision marked revoked, which is what rotates the content key, so the removed session
 * never receives a version written after it. A manager machine also stops managing. This device's
 * own key, and the last manager, are never revoked here: another manager revokes this one.
 */
export async function revokeRelaySessionKey(
  input: KeyringInput & Readonly<{ senderKeyId: string }>
): Promise<Readonly<{ revoked: number }> | 'not_manager' | 'refused'> {
  const current = await managedKeyring(input)
  if (typeof current === 'string') return current
  return changeSenderKeys(
    input,
    current,
    async () => (entry) => (entry.senderKeyId === input.senderKeyId ? 'revoke' : undefined)
  )
}

/** Why a change to who manages the keyring was not made. */
export type RelayManagerChangeRefusal =
  | 'not_manager'
  | 'refused'
  | 'unknown_device'
  | 'not_owner'
  | 'last_manager'
  | 'outdated'

/**
 * On a manager device, makes another of the owner's machines a manager (`manage: true`), or stops a
 * machine managing (`false`), this one included. The last manager always stays, so the owner never
 * locks themself out. The first second manager turns the keyring into version 2, which a release
 * before KEYRING_V2_MINIMUM_SOFTWARE_VERSION cannot read, so that waits (`outdated`) until every
 * live machine runs one that can (`relayKeyringOutdatedDevices`).
 */
export async function setRelayDeviceManager(
  input: KeyringInput & Readonly<{ deviceId: string; manage: boolean }>
): Promise<Readonly<{ changed: boolean }> | RelayManagerChangeRefusal> {
  const current = await managedKeyring(input)
  if (typeof current === 'string') return current
  if (
    input.manage &&
    current.keyring.keyringVersion === 1 &&
    (await relayKeyringOutdatedDevices(input, current.keyring)).length > 0
  )
    return 'outdated'
  let refusal: RelayManagerChangeRefusal | undefined
  const committed = await commitKeyringChange(input, current, async (keyring) => {
    const managers = keyringManagers(keyring)
    const managing = managers.some((manager) => manager.deviceId === input.deviceId)
    if (managing === input.manage) return null
    if (!input.manage) {
      if (managers.length <= 1) {
        refusal = 'last_manager'
        return null
      }
      return {
        entries: keyring.entries,
        managers: managers.filter((manager) => manager.deviceId !== input.deviceId),
      }
    }
    const entry = keyring.entries.find(
      (candidate) =>
        candidate.kind === 'device' &&
        candidate.deviceId === input.deviceId &&
        candidate.revokedAt === undefined
    )
    if (!entry) {
      refusal = 'unknown_device'
      return null
    }
    if (
      entry.scope !== undefined ||
      !ownsKeyring({ ...input, principalId: entry.principalId }, keyring)
    ) {
      refusal = 'not_owner'
      return null
    }
    return {
      entries: keyring.entries,
      managers: [
        ...managers,
        {
          deviceId: input.deviceId,
          signingKeyId: entry.senderKeyId,
          signingPublicKey: entry.signingPublicKey,
        },
      ],
    }
  })
  if (refusal) return refusal
  if (typeof committed === 'string') return committed
  return { changed: committed.keyring.revision !== current.keyring.revision }
}

/** One device or session key of the keyring, as the machines list shows it. */
export type RelayKeyringMember = Readonly<{
  senderKeyId: string
  kind: 'device' | 'session'
  deviceId?: string
  principalId: string
  manager: boolean
  genesis: boolean
  access: RelayKeyAccess
  approvedAt: string
}>

/**
 * The live keys of the newest verified keyring, with who manages it, for the machines list. Null
 * when no keyring can be read.
 */
export async function relayKeyringMembers(
  input: KeyringInput
): Promise<readonly RelayKeyringMember[] | null> {
  let keyring: AuthorizedSenderKeyring
  try {
    keyring = await verifiedRelayKeyring(input)
  } catch {
    return null
  }
  const genesis = keyringGenesis(keyring)
  return keyring.entries
    .filter((entry) => entry.revokedAt === undefined)
    .map((entry) => ({
      senderKeyId: entry.senderKeyId,
      kind: entry.kind,
      ...(entry.deviceId === undefined ? {} : { deviceId: entry.deviceId }),
      principalId: entry.principalId,
      manager: isKeyringManager(keyring, entry.senderKeyId),
      genesis: entry.senderKeyId === genesis.signingKeyId,
      access: relayKeyAccess(entry.scope),
      approvedAt: entry.approvedAt,
    }))
}

/** Revokes keys, or limits them to their person's own machines, in one signed revision. */
async function changeSenderKeys(
  input: KeyringInput,
  current: Managed,
  decide: (
    keyring: AuthorizedSenderKeyring
  ) => Promise<(entry: AuthorizedSenderKey) => 'revoke' | 'limit' | undefined>
): Promise<Readonly<{ revoked: number }> | 'refused'> {
  let revoked = 0
  const committed = await commitKeyringChange(input, current, async (keyring, issuedAt) => {
    revoked = 0
    let limited = 0
    const decision = await decide(keyring)
    const entries = keyring.entries.map((entry): AuthorizedSenderKey => {
      // This device's own key signs the revision and is never revoked here.
      if (entry.senderKeyId === current.signer.keyId || entry.revokedAt !== undefined) return entry
      const change = decision(entry)
      if (change === undefined) return entry
      if (change === 'limit') {
        limited += 1
        return { ...entry, scope: 'own' }
      }
      revoked += 1
      return { ...entry, revokedAt: issuedAt }
    })
    if (revoked + limited === 0) return null
    // Only a live key without a limit manages.
    const live = new Set(
      entries
        .filter((entry) => entry.revokedAt === undefined && entry.scope === undefined)
        .map((entry) => entry.senderKeyId)
    )
    const managers = keyringManagers(keyring)
    const kept = managers.filter((manager) => live.has(manager.signingKeyId))
    return { entries, ...(kept.length === managers.length ? {} : { managers: kept }) }
  })
  if (committed === 'refused' || committed === 'not_manager') return 'refused'
  if (revoked === 0) return { revoked }
  if ((await publishContentKeys(input, committed)) === 'refused') return 'refused'
  return { revoked }
}

/** The change one round makes to the newest keyring; null when there is nothing to change. */
export type KeyringChange = Readonly<{
  entries: readonly AuthorizedSenderKey[]
  /** The whole new manager set, when it changes. */
  managers?: readonly KeyringManager[]
}>

/**
 * Signs `change` on top of the newest keyring and publishes it, and keeps it as the accepted
 * keyring only once Adea took it. When another manager published first (Adea answers 409), reads
 * the newest keyring and applies the change again on top of it, a few times; `change` returns null
 * once there is nothing left to do. The keyring read after a 409 must extend the accepted one and be
 * newer: Adea cannot answer 409 to hand back an older keyring or a branch (and so undo a revocation).
 * A signed revision Adea never took is only pending: it is never kept, and the next attempt signs
 * the same revision number again on top of whatever Adea then proves is newer.
 */
export async function commitKeyringChange(
  input: KeyringInput,
  current: Managed,
  change: (keyring: AuthorizedSenderKeyring, issuedAt: string) => Promise<KeyringChange | null>
): Promise<Managed | 'not_manager' | 'refused'> {
  let base = current
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const issuedAt = (input.now?.() ?? new Date()).toISOString()
    const next = await change(base.keyring, issuedAt)
    if (next === null) return base
    const keyring = await signNextKeyring(input, base, next, issuedAt)
    const published = await publish(input, keyring)
    if (published === 'refused') return 'refused'
    if (published !== 'conflict') {
      await writeKeyring(input.statePath, keyring)
      return { ...base, keyring }
    }
    // Another manager published first: start again from its revision, which must extend ours.
    const fresh = await managedKeyring(input)
    if (typeof fresh === 'string') return fresh
    if (fresh.keyring.revision <= base.keyring.revision) return 'refused'
    base = fresh
  }
  return 'refused'
}

/**
 * The next revision: version 1 while the genesis device alone manages and signs, else version 2,
 * with a new manager certificate when the manager set changes.
 */
async function signNextKeyring(
  input: KeyringInput,
  current: Managed,
  change: KeyringChange,
  issuedAt: string
): Promise<AuthorizedSenderKeyring> {
  const { keyring, signer } = current
  const revision = keyring.revision + 1
  const before = keyringManagers(keyring)
  const managers = change.managers ?? before
  const same =
    managers.length === before.length &&
    managers.every((manager) =>
      before.some((previous) => previous.signingKeyId === manager.signingKeyId)
    )
  if (keyring.keyringVersion === 1 && same) {
    const { signature: _signature, ...body } = keyring
    return signCloudKeyring(
      {
        ...body,
        revision,
        issuedAt,
        entries: [...change.entries],
      } satisfies AuthorizedSenderKeyringBody,
      signer
    )
  }
  const genesis = keyringGenesis(keyring)
  const chain = keyring.keyringVersion === 2 ? keyring.managerChain : []
  const managerChain = same
    ? chain
    : appendManagerCertificate(
        chain,
        await certifyKeyringManagers({ keyring, revision, managers, signer })
      )
  const wasRevoked = new Set(
    keyring.entries
      .filter((entry) => entry.revokedAt !== undefined)
      .map((entry) => entry.senderKeyId)
  )
  return signCloudKeyring(
    {
      keyringVersion: 2,
      workspaceId: keyring.workspaceId,
      revision,
      issuedAt,
      genesisDeviceId: genesis.deviceId,
      genesisSigningKeyId: genesis.signingKeyId,
      signerKeyId: signer.keyId,
      previousKeyringDigest: await keyringDigest(keyring),
      managerChain: [...managerChain],
      // A key revoked in this revision says so, which is what rotates the content key past it.
      entries: change.entries.map((entry) =>
        entry.revokedAt !== undefined && !wasRevoked.has(entry.senderKeyId)
          ? { ...entry, revokedInRevision: revision }
          : entry
      ),
    } satisfies ManagedSenderKeyringBody,
    signer
  )
}

/** A machine the owner may choose to manage the keyring, as the genesis device offers it. */
export type RelayManagerCandidate = Readonly<{ deviceId: string; approvedAt: string }>

/** A live machine that runs a release too old to read a version 2 keyring. */
export type RelayOutdatedDevice = Readonly<{
  deviceId: string
  displayName: string | null
  softwareVersion: string | null
}>

/**
 * The one question the genesis device asks its person, while it alone manages the keyring: which
 * of their other live, full-access machines manage beside it. Null once answered (here or by
 * making a manager by hand), on any other device, or when there is no such machine. `outdated`
 * lists the machines that must update first.
 */
export async function relayManagerChoice(input: KeyringInput): Promise<Readonly<{
  candidates: readonly RelayManagerCandidate[]
  outdated: readonly RelayOutdatedDevice[]
}> | null> {
  if (!isGenesis(input.pairing) || managerChoiceAnswered(input.statePath)) return null
  const current = await managedKeyring(input)
  if (typeof current === 'string' || current.keyring.keyringVersion !== 1) return null
  const candidates = managerCandidates(input, current.keyring)
  if (candidates.length === 0) return null
  return {
    candidates: candidates.map((entry) => ({
      deviceId: entry.deviceId!,
      approvedAt: entry.approvedAt,
    })),
    outdated: await relayKeyringOutdatedDevices(input, current.keyring),
  }
}

/**
 * The genesis device person's answer to `relayManagerChoice`: the machines in `deviceIds` manage
 * from the next revision on. An empty choice only records the answer. Refused while a machine is
 * too old to read the version 2 keyring the choice makes (`outdated`).
 */
export async function chooseRelayManagers(
  input: KeyringInput & Readonly<{ deviceIds: readonly string[] }>
): Promise<Readonly<{ changed: boolean }> | 'not_manager' | 'refused' | 'outdated'> {
  if (!isGenesis(input.pairing)) return 'not_manager'
  const current = await managedKeyring(input)
  if (typeof current === 'string') return current
  if (input.deviceIds.length === 0) {
    answerManagerChoice(input.statePath)
    return { changed: false }
  }
  if (
    current.keyring.keyringVersion === 1 &&
    (await relayKeyringOutdatedDevices(input, current.keyring)).length > 0
  )
    return 'outdated'
  const chosen = new Set(input.deviceIds)
  const committed = await commitKeyringChange(input, current, async (keyring) => {
    const managers = keyringManagers(keyring)
    const added = managerCandidates(input, keyring).filter(
      (entry) =>
        chosen.has(entry.deviceId!) &&
        !managers.some((manager) => manager.signingKeyId === entry.senderKeyId)
    )
    if (added.length === 0) return null
    return {
      entries: keyring.entries,
      managers: [
        ...managers,
        ...added.map((entry) => ({
          deviceId: entry.deviceId!,
          signingKeyId: entry.senderKeyId,
          signingPublicKey: entry.signingPublicKey,
        })),
      ],
    }
  })
  if (typeof committed === 'string') return committed
  answerManagerChoice(input.statePath)
  if (committed.keyring.revision === current.keyring.revision) return { changed: false }
  await publishContentKeys(input, committed)
  return { changed: true }
}

/** The owner's other live, full-access machines that do not manage the keyring yet. */
function managerCandidates(input: KeyringInput, keyring: AuthorizedSenderKeyring) {
  if (!ownsKeyring(input, keyring)) return []
  const owner = input.pairing.relay.principalId
  return keyring.entries.filter(
    (entry) =>
      entry.kind === 'device' &&
      entry.deviceId !== undefined &&
      entry.principalId === owner &&
      entry.revokedAt === undefined &&
      entry.scope === undefined &&
      !isPiRelayRecoveryDeviceId(entry.deviceId) &&
      !isKeyringManager(keyring, entry.senderKeyId)
  )
}

function managerChoicePath(statePath: string): string {
  return `${statePath}.manager-choice`
}

function managerChoiceAnswered(statePath: string): boolean {
  try {
    readFileSync(managerChoicePath(statePath))
    return true
  } catch {
    return false
  }
}

function answerManagerChoice(statePath: string): void {
  writeFileDurably(managerChoicePath(statePath), `${new Date().toISOString()}\n`)
}

/** The workspace's machines as Adea lists them; empty when it cannot say. */
export async function workspaceRuntimeNodes(
  input: KeyringInput
): Promise<Array<Record<string, unknown>>> {
  try {
    const response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/runtime-nodes`,
      { method: 'GET', headers: desktopHeaders(input) }
    )
    const body = response.ok
      ? ((await response.json().catch(() => null)) as { nodes?: unknown } | null)
      : null
    return Array.isArray(body?.nodes) ? (body.nodes as Array<Record<string, unknown>>) : []
  } catch {
    return []
  }
}

/** The name the person gave one of the workspace's machines, as Adea lists it. */
export async function relayDeviceName(
  input: KeyringInput,
  deviceId: string
): Promise<string | undefined> {
  const node = (await workspaceRuntimeNodes(input)).find(
    (candidate) => candidate?.controlPlaneRuntimeNodeRefId === deviceId
  )
  return typeof node?.displayName === 'string' ? node.displayName : undefined
}

/**
 * The workspace's Octy host choice as Adea keeps it (Settings › Octy › Runs on); undefined when it
 * cannot be read. A null host means the workspace's first machine, the keyring's genesis device.
 */
export async function relayOctyHost(input: KeyringInput): Promise<PiDeviceOctyHost | undefined> {
  try {
    const response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/octy-host`,
      { method: 'GET', headers: desktopHeaders(input) }
    )
    if (!response.ok) return undefined
    return parsePiDeviceOctyHost(await response.json().catch(() => null)) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * The live machines of `keyring`, and the one asking to join it, that Adea lists with a release
 * older than `minimum`, or does not list at all: they could not read what that release added (by
 * default a version 2 keyring), so it waits for them. Every machine counts as outdated when Adea cannot
 * say. Browser and phone sessions run the web app Adea serves, which is current.
 */
export async function relayKeyringOutdatedDevices(
  input: KeyringInput,
  keyring: AuthorizedSenderKeyring,
  minimum: string = KEYRING_V2_MINIMUM_SOFTWARE_VERSION,
  joiningDeviceId?: string
): Promise<readonly RelayOutdatedDevice[]> {
  // This device runs this release, whatever Adea last heard from it.
  const live = keyring.entries.flatMap((entry) =>
    entry.kind === 'device' &&
    entry.revokedAt === undefined &&
    entry.deviceId !== undefined &&
    entry.deviceId !== input.pairing.runtimeNodeRefId &&
    // A recovery key is no machine: it runs no release, and reads what its holder's machine reads.
    !isPiRelayRecoveryDeviceId(entry.deviceId)
      ? [entry.deviceId]
      : []
  )
  if (joiningDeviceId !== undefined && !live.includes(joiningDeviceId)) live.push(joiningDeviceId)
  // Unknown: every machine counts as outdated below.
  const nodes = await workspaceRuntimeNodes(input)
  return live.flatMap((deviceId) => {
    const node = nodes.find(
      (candidate) =>
        candidate?.controlPlaneRuntimeNodeRefId === deviceId && candidate.pairingState === 'paired'
    )
    const version = typeof node?.softwareVersion === 'string' ? node.softwareVersion : null
    if (version !== null && isReleaseVersion(version) && !versionLessThan(version, minimum))
      return []
    return [
      {
        deviceId,
        displayName: typeof node?.displayName === 'string' ? node.displayName : null,
        softwareVersion: version,
      },
    ]
  })
}

/** Whether this device's person owns the keyring: the person of its genesis device. */
export function ownsKeyring(
  input: Readonly<{ pairing: PiDevicePairing; principalId?: string }>,
  keyring: AuthorizedSenderKeyring
): boolean {
  const genesis = keyringGenesis(keyring)
  const owner = keyring.entries.find(
    (entry) => entry.kind === 'device' && entry.senderKeyId === genesis.signingKeyId
  )?.principalId
  return owner !== undefined && owner === (input.principalId ?? input.pairing.relay.principalId)
}

/**
 * The workspace keyring this machine trusts: the newest one it verified, from its own copy or from
 * Adea, checked against the pinned genesis key along the manager chain, never older than its own
 * copy or `minimumRevision`, and extending the head it last accepted. Adea only forwards it; a
 * keyring that does not verify is refused.
 */
export async function verifiedRelayKeyring(
  input: KeyringInput & Readonly<{ minimumRevision?: number }>
): Promise<AuthorizedSenderKeyring> {
  const pinned = await pinnedGenesisKey(input.pairing)
  const head = acceptedHead(input.statePath, input.pairing)
  const stored = await readKeyring(
    input.statePath,
    pinned,
    input.pairing.controlPlaneWorkspaceId,
    head
  )
  const trusted = typeof stored === 'object' ? stored : undefined
  let fetched: AuthorizedSenderKeyring | undefined
  try {
    fetched = await verifyRelayKeyringAnswer(
      input,
      (await readRelayKeyring(input))?.keyring,
      trusted,
      { pinned }
    )
  } catch (error) {
    if (!trusted) throw error
  }
  const newest =
    fetched && (!trusted || fetched.revision >= trusted.revision) ? fetched : (trusted ?? fetched)
  if (!newest || newest.revision < (input.minimumRevision ?? 1))
    throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
  if (fetched && newest === fetched && fetched.revision !== trusted?.revision)
    await writeKeyring(input.statePath, fetched)
  return newest
}

/**
 * How long one plain keyring read from Adea answers every plain read of the same workspace and
 * session that sets `shareKeyringReads` (adea#292, Dec 21). `keepWraps` and `revokeDepartures`
 * each read the keyring every `RELAY_MEMBERSHIP_POLL_MS` (index.ts), on timers started together,
 * so they asked Adea twice within a few milliseconds: two of octy-web's most frequent requests on
 * Workers Free. Ten seconds joins those two and no others; a publication from this device forgets
 * the shared read at once.
 */
export const RELAY_KEYRING_SHARE_MS = 10_000

type RelayKeyringAnswer = {
  keyring?: unknown
  denial?: unknown
  revisions?: unknown
  wraps?: unknown
} | null

/** Shared reads per transport (the injected `fetchImpl`, else the global fetch), then per key. */
const sharedKeyringReads = new WeakMap<
  object,
  Map<string, { at: number; answer: Promise<RelayKeyringAnswer> }>
>()

function sharedKeyringReadsOf(input: KeyringInput) {
  const transport = input.fetchImpl ?? globalThis
  let reads = sharedKeyringReads.get(transport)
  if (!reads) {
    reads = new Map()
    sharedKeyringReads.set(transport, reads)
  }
  return reads
}

const sharedKeyringScope = (input: KeyringInput) =>
  `${input.cloudOrigin}\n${input.workspaceId}\n${input.session.sessionId}\n${input.session.credential}\n`

const sharedKeyringKey = (input: KeyringInput) =>
  `${sharedKeyringScope(input)}${input.contentKeyRecipient ?? ''}`

/** Drops the shared plain keyring reads of this workspace and session; see `RELAY_KEYRING_SHARE_MS`. */
export function forgetSharedRelayKeyringRead(input: KeyringInput): void {
  const reads = sharedKeyringReadsOf(input)
  // Whichever wraps a read asked for, its keyring is the one that changed.
  for (const key of reads.keys()) if (key.startsWith(sharedKeyringScope(input))) reads.delete(key)
}

/**
 * The content key wraps that came with this round's shared keyring read, as `relay/content-keys`
 * serves them; undefined when there was no such read or Adea did not send them (an older server),
 * and the caller then asks that route.
 */
export async function sharedContentKeyWraps(
  input: KeyringInput
): Promise<readonly unknown[] | undefined> {
  const shared = sharedKeyringReadsOf(input).get(sharedKeyringKey(input))
  if (!shared || Date.now() - shared.at >= RELAY_KEYRING_SHARE_MS) return undefined
  const wraps = (await shared.answer.catch(() => null))?.wraps
  return Array.isArray(wraps) ? wraps : undefined
}

async function readRelayKeyring(
  input: KeyringInput,
  requestId?: string,
  after?: number
): Promise<RelayKeyringAnswer> {
  // Only the plain read is shared, and only where the caller asks: an approval request's denial
  // and a revision walk are asked fresh.
  if (!input.shareKeyringReads || requestId || after !== undefined)
    return fetchRelayKeyring(input, requestId, after)
  const reads = sharedKeyringReadsOf(input)
  const key = sharedKeyringKey(input)
  const at = Date.now()
  const shared = reads.get(key)
  if (shared && at - shared.at < RELAY_KEYRING_SHARE_MS) return shared.answer
  const answer = fetchRelayKeyring(input)
  reads.set(key, { at, answer })
  // A failed read is never shared: the next caller asks again.
  answer.catch(() => {
    if (reads.get(key)?.answer === answer) reads.delete(key)
  })
  return answer
}

async function fetchRelayKeyring(
  input: KeyringInput,
  requestId?: string,
  after?: number
): Promise<RelayKeyringAnswer> {
  const url = new URL(`${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring`)
  if (requestId) url.searchParams.set('approvalRequest', requestId)
  if (after !== undefined) url.searchParams.set('after', String(after))
  if (input.contentKeyRecipient && !requestId && after === undefined)
    url.searchParams.set('recipient', input.contentKeyRecipient)
  const response = await cloudFetch(input.fetchImpl)(url.toString(), {
    method: 'GET',
    headers: desktopHeaders(input),
  })
  if (!response.ok) throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
  return (await response.json().catch(() => null)) as RelayKeyringAnswer
}

/**
 * From when a version 2 keyring this device holds obliges Adea to hand over every revision after
 * it (CP190-F46, as control-plane's pi-host `PI_HOST_KEYRING_PATH_REQUIRED_FROM`). The relay keeps
 * every revision published since then, so a keyring held from before still takes a jump along the
 * manager chain, as before.
 */
export const KEYRING_PATH_REQUIRED_FROM = '2026-12-07T00:00:00.000Z'

/** The revision to walk from to reach `candidate`, or undefined when it may be verified as is. */
export function keyringPathFrom(
  trusted: AuthorizedSenderKeyring | undefined,
  head: KeyringHead | undefined,
  candidate: unknown
): number | undefined {
  if (trusted?.keyringVersion !== 2) return undefined
  if (!(Date.parse(trusted.issuedAt) >= Date.parse(KEYRING_PATH_REQUIRED_FROM))) return undefined
  const revision = revisionOf(candidate)
  if ((candidate as { keyringVersion?: unknown } | null)?.keyringVersion !== 2) return undefined
  if (revision === undefined) return undefined
  const from = Math.max(trusted.revision, head?.revision ?? 0)
  return revision > from + 1 ? from : undefined
}

function revisionOf(keyring: unknown): number | undefined {
  const revision =
    keyring !== null && typeof keyring === 'object'
      ? (keyring as { revision?: unknown }).revision
      : undefined
  return typeof revision === 'number' && Number.isSafeInteger(revision) ? revision : undefined
}

/** Bounded cache of successful direct verifications, keyed by every input of the pure check. */
const VERIFIED_RELAY_KEYRING_ANSWERS_MAX = 32
const verifiedRelayKeyringAnswers = new Map<string, AuthorizedSenderKeyring>()

async function verifyCachedRelayKeyringAnswer(
  input: KeyringInput & Readonly<{ minimumRevision?: number }>,
  keyring: unknown,
  trusted: AuthorizedSenderKeyring | undefined,
  base: Readonly<{
    pinned: Awaited<ReturnType<typeof pinnedGenesisKey>>
    workspaceId: string
    minimumRevision?: number
    head?: KeyringHead
  }>
): Promise<AuthorizedSenderKeyring> {
  const cacheKey = JSON.stringify([
    keyring,
    base.pinned.primaryDeviceId,
    base.pinned.keyId,
    base.pinned.publicKey,
    base.workspaceId,
    input.minimumRevision ?? null,
    base.head ?? null,
    trusted ?? null,
  ])
  const cached = verifiedRelayKeyringAnswers.get(cacheKey)
  if (cached !== undefined) {
    verifiedRelayKeyringAnswers.delete(cacheKey)
    verifiedRelayKeyringAnswers.set(cacheKey, cached)
    return structuredClone(cached)
  }
  const verified = await verifyAuthorizedSenderKeyring({
    ...base,
    keyring,
    ...(trusted === undefined ? {} : { trusted }),
  })
  verifiedRelayKeyringAnswers.set(cacheKey, structuredClone(verified))
  if (verifiedRelayKeyringAnswers.size > VERIFIED_RELAY_KEYRING_ANSWERS_MAX)
    verifiedRelayKeyringAnswers.delete(verifiedRelayKeyringAnswers.keys().next().value!)
  return verified
}

async function verifyRelayKeyringAnswer(
  input: KeyringInput & Readonly<{ minimumRevision?: number }>,
  keyring: unknown,
  trusted?: AuthorizedSenderKeyring,
  known?: Readonly<{ pinned: Awaited<ReturnType<typeof pinnedGenesisKey>> }>
) {
  const pinned = known ? known.pinned : await pinnedGenesisKey(input.pairing)
  // Read the accepted head after the awaited answer: a concurrent read may have kept a newer
  // revision while this one was in flight, and this answer must extend that head too.
  const head = acceptedHead(input.statePath, input.pairing)
  const base = {
    pinned,
    workspaceId: input.pairing.controlPlaneWorkspaceId,
    ...(input.minimumRevision === undefined ? {} : { minimumRevision: input.minimumRevision }),
    ...(head === undefined ? {} : { head }),
  }
  const from = keyringPathFrom(trusted, head, keyring)
  if (from === undefined) return verifyCachedRelayKeyringAnswer(input, keyring, trusted, base)
  // More than one revision on: walk the revisions in between, a page at a time, so every step's
  // `previousKeyringDigest` link is checked (CP190-F46). A gap Adea does not fill is refused.
  const target = revisionOf(keyring)!
  let held: AuthorizedSenderKeyring | undefined = trusted
  let at = from
  while (target > at + 1) {
    const page = (await readRelayKeyring(input, undefined, at))?.revisions
    const steps = (Array.isArray(page) ? page : []).filter((step) => {
      const revision = revisionOf(step)
      return revision !== undefined && revision > at && revision < target
    })
    if (steps.length === 0) throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
    held = await verifyAuthorizedSenderKeyringPath({
      ...base,
      keyring: steps.at(-1),
      intermediates: steps.slice(0, -1),
      ...(held === undefined ? {} : { trusted: held }),
    })
    at = held.revision
  }
  return verifyAuthorizedSenderKeyringPath({
    ...base,
    keyring,
    intermediates: [],
    ...(held === undefined ? {} : { trusted: held }),
  })
}

/**
 * The head of the newest keyring this machine accepted (`<keyring>.head.json`). A machine that has
 * accepted none yet, and keeps no keyring, takes the head Adea handed it when it paired, so it
 * trusts the chain from there rather than from the genesis key alone; Adea could lie to a brand-new
 * machine, as it could about the genesis key (relay-pin.ts), but never about a keyring this machine
 * has seen. A machine that keeps a keyring from before heads were kept verifies it from the genesis
 * key and keeps its head from then on.
 */
export function acceptedHead(statePath: string, pairing: PiDevicePairing): KeyringHead | undefined {
  try {
    const parsed = KeyringHeadSchema.safeParse(
      JSON.parse(readFileSync(keyringHeadPath(statePath), 'utf8'))
    )
    if (parsed.success) return parsed.data
  } catch {
    // No head kept yet, or a damaged one: read as none below.
  }
  if (existsSync(statePath) || existsSync(keyringBackupPath(statePath))) return undefined
  return pairing.relay.keyringHead
}

/** Where the head of the newest accepted keyring is kept. */
export function keyringHeadPath(path: string): string {
  return `${path}.head.json`
}

/**
 * Writes the head Adea handed this machine when it paired (`pairing.relay.keyringHead`) as the
 * head this machine accepted, when it has accepted no keyring yet, before the Pi host starts
 * (CP190-F45). The host reads that file (`PI_HOST_RELAY_KEYRING_HEAD_FILE`), so its first relay
 * keyring must extend the head this machine already trusts (acceptedHead), not any genuine keyring
 * the relay hands it: an old one from before a key was revoked is refused. Nothing changes for the
 * desktop, whose acceptedHead already answers that head. True when it wrote the head.
 */
export function seedPairingKeyringHead(statePath: string, pairing: PiDevicePairing): boolean {
  const head = pairing.relay.keyringHead
  const path = keyringHeadPath(statePath)
  if (head === undefined || existsSync(path)) return false
  if (existsSync(statePath) || existsSync(keyringBackupPath(statePath))) return false
  writeFileDurably(path, `${JSON.stringify(head)}\n`)
  return true
}

/** The genesis key this machine pinned when it paired (relay-pin.ts), as the protocol takes it. */
const PINNED_GENESIS_KEY_IDS_MAX = 64
const pinnedGenesisKeyIds = new Map<string, Promise<string>>()

export async function pinnedGenesisKey(pairing: PiDevicePairing) {
  const { primaryDeviceId, primarySigningPublicKey } = pairing.relay
  const cacheKey = `${primaryDeviceId}\n${primarySigningPublicKey}`
  let keyId = pinnedGenesisKeyIds.get(cacheKey)
  if (keyId === undefined) {
    keyId = relaySigningKeyId('device', primarySigningPublicKey)
    if (pinnedGenesisKeyIds.size >= PINNED_GENESIS_KEY_IDS_MAX)
      pinnedGenesisKeyIds.delete(pinnedGenesisKeyIds.keys().next().value!)
    pinnedGenesisKeyIds.set(cacheKey, keyId)
    keyId.catch(() => {
      if (pinnedGenesisKeyIds.get(cacheKey) === keyId) pinnedGenesisKeyIds.delete(cacheKey)
    })
  }
  return {
    primaryDeviceId,
    keyId: await keyId,
    publicKey: primarySigningPublicKey,
  }
}

/**
 * The keyring this machine last verified and kept, without asking Adea; undefined when it has none
 * or it no longer verifies against the pinned genesis key.
 */
export async function storedRelayKeyring(
  statePath: string,
  pairing: PiDevicePairing
): Promise<AuthorizedSenderKeyring | undefined> {
  try {
    const stored = await readKeyring(
      statePath,
      await pinnedGenesisKey(pairing),
      pairing.controlPlaneWorkspaceId,
      acceptedHead(statePath, pairing)
    )
    return typeof stored === 'object' ? stored : undefined
  } catch {
    return undefined
  }
}

/** Whether this machine is the keyring's genesis device: the one every machine pins. */
export function isGenesis(pairing: PiDevicePairing): boolean {
  return pairing.runtimeNodeRefId === pairing.relay.primaryDeviceId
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
 * On a manager device, the workspace key's fingerprint when the newest keyring already holds the
 * person's own session key with `sessionFingerprint`, live and with command access; null otherwise,
 * and on any device that does not manage the keyring. The desktop window reads it after a restart:
 * its session may have been approved before the window pinned the workspace key, and an approved
 * key is never asked about again.
 */
export async function approvedOwnSessionManager(
  input: KeyringInput,
  sessionFingerprint: string
): Promise<string | null> {
  const current = await managedKeyring(input, { offline: true })
  if (typeof current === 'string') return null
  for (const entry of current.keyring.entries) {
    if (
      entry.kind !== 'session' ||
      entry.principalId !== input.pairing.relay.principalId ||
      entry.revokedAt !== undefined ||
      entry.scope !== undefined
    )
      continue
    if ((await piRelayKeyFingerprint(entry.signingPublicKey)) === sessionFingerprint)
      return piRelayKeyFingerprint(input.pairing.relay.primarySigningPublicKey)
  }
  return null
}

// The device signing key, derived once per identity (its secrets object is frozen and kept for the
// life of the identity).
const deviceSigningKeys = new WeakMap<object, Promise<RelaySigningKeyPair>>()

export function deviceSigningKey(identity: PiDeviceIdentity): Promise<RelaySigningKeyPair> {
  let key = deviceSigningKeys.get(identity.relaySecrets)
  if (!key) {
    key = relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
    // A failed derivation is not kept, so the next call tries again.
    key.catch(() => deviceSigningKeys.delete(identity.relaySecrets))
    deviceSigningKeys.set(identity.relaySecrets, key)
  }
  return key
}

/**
 * This device's signing key and the newest keyring, when this device manages it; `not_manager`
 * otherwise. The genesis device makes the first revision on first use, and only then: once it has
 * accepted a keyring (its head is kept) it never starts over. Every manager reads the newest
 * revision from Adea (another manager may have signed one), verified along the chain from the
 * pinned genesis key and extending the copy and head it accepted, and keeps it only when it is
 * newer. `offline` uses the own copy alone.
 */
export async function managedKeyring(
  input: KeyringInput,
  options: Readonly<{ offline?: boolean }> = {}
): Promise<Managed | 'not_manager' | 'refused'> {
  const { pairing, identity } = input
  const signer = await deviceSigningKey(identity)
  const genesis = isGenesis(pairing)
  if (genesis && signer.publicKey !== pairing.relay.primarySigningPublicKey)
    return refusedAt(input, 'genesis_key_changed')
  const pinned = await pinnedGenesisKey(pairing).catch(() => null)
  if (!pinned) return refusedAt(input, 'genesis_key_unpinned')
  const head = acceptedHead(input.statePath, pairing)
  const stored = await readKeyring(input.statePath, pinned, pairing.controlPlaneWorkspaceId, head)
  // A keyring file that no longer verifies is never replaced by a first revision: that would
  // drop every approval and revocation it recorded.
  if (stored === 'invalid' && genesis) return refusedAt(input, 'stored_keyring_invalid')
  let keyring = typeof stored === 'object' ? stored : undefined
  if (genesis && keyring && keyring.revision < CLOUD_KEYRING_FIRST_REVISION) {
    keyring = await carriedForward(keyring, signer, input.now)
    await writeKeyring(input.statePath, keyring)
  }
  if (!options.offline) {
    try {
      const fetched = await verifyRelayKeyringAnswer(
        input,
        (await readRelayKeyring(input))?.keyring,
        keyring,
        { pinned }
      )
      if (!keyring || fetched.revision > keyring.revision) {
        keyring = fetched
        await writeKeyring(input.statePath, fetched)
      }
    } catch {
      // Adea has none yet, is unreachable, or answered with one that does not verify or extend
      // this device's copy: the copy stands.
    }
  }
  // The first revision, only on a genesis device that never accepted one.
  if (genesis && !keyring && head === undefined) {
    keyring = await firstKeyring(input, signer)
    await writeKeyring(input.statePath, keyring)
  }
  if (!keyring)
    return head !== undefined && genesis ? refusedAt(input, 'keyring_missing') : 'not_manager'
  return isKeyringManager(keyring, signer.keyId) ? { signer, keyring } : 'not_manager'
}

/** Signs a revision of the published keyring, never one the loopback session's keyring uses. */
function signCloudKeyring(
  body: Parameters<typeof signAuthorizedSenderKeyring>[0],
  signer: RelaySigningKeyPair
): Promise<AuthorizedSenderKeyring> {
  assertCloudKeyringBody(body)
  return signAuthorizedSenderKeyring(body, signer)
}

/**
 * A keyring a release before keyring-origin.ts stored below CLOUD_KEYRING_FIRST_REVISION, signed
 * again at that revision with the same entries. Its issue time is kept, so a second call signs the
 * same bytes and two concurrent callers never publish different keyrings at one revision.
 */
function carriedForward(
  stored: AuthorizedSenderKeyring,
  genesis: RelaySigningKeyPair,
  now: (() => Date) | undefined
): Promise<AuthorizedSenderKeyring> {
  if (stored.keyringVersion !== 1) throw new Error('PI_RELAY_KEYRING_RESERVED')
  const { signature: _signature, ...body } = stored
  const issuedAt =
    keyringOrigin(stored) === 'cloud' ? stored.issuedAt : (now?.() ?? new Date()).toISOString()
  return signCloudKeyring({ ...body, revision: CLOUD_KEYRING_FIRST_REVISION, issuedAt }, genesis)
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
): Promise<Exclude<RelayKeyringPublication, 'not_manager'> | 'conflict'> {
  let response: Response
  // Whatever the answer, the next plain read asks Adea for the keyring as it is now.
  forgetSharedRelayKeyringRead(input)
  try {
    response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/keyring`,
      { method: 'PUT', headers: desktopHeaders(input), body: JSON.stringify(keyring) }
    )
  } catch {
    return 'refused'
  } finally {
    forgetSharedRelayKeyringRead(input)
  }
  // 409 CONFLICT: another manager published a revision first.
  if (response.status === 409) {
    const code = ((await response.json().catch(() => null)) as { code?: unknown } | null)?.code
    return code === 'RELAY_KEYRING_CONFLICT' ? 'conflict' : 'refused'
  }
  // 202: no machine is connected yet; Adea keeps the keyring and hands it over on connect.
  return response.status === 202 ? 'kept' : response.ok ? 'published' : 'refused'
}

async function firstKeyring(
  input: Readonly<{ pairing: PiDevicePairing; identity: PiDeviceIdentity; now?: () => Date }>,
  genesis: Awaited<ReturnType<typeof relaySigningKeyPairFromSeed>>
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
      primarySigningKeyId: genesis.keyId,
      entries: [
        {
          senderKeyId: genesis.keyId,
          kind: 'device',
          principalId: input.pairing.relay.principalId,
          deviceId: input.pairing.runtimeNodeRefId,
          signingPublicKey: genesis.publicKey,
          encryptionKeyId: encryption.keyId,
          encryptionPublicKey: encryption.publicKey,
          approvedAt: issuedAt,
        },
      ],
    },
    genesis
  )
}

/**
 * The stored keyring when it verifies against the pinned genesis key; undefined when none is
 * stored. When the file is damaged or gone but the last-good copy beside it verifies, that copy is
 * used and the file is restored from it, so a damaged file never wedges a manager device.
 */
async function readKeyring(
  path: string,
  pinned: Parameters<typeof verifyAuthorizedSenderKeyring>[0]['pinned'],
  workspaceId: string,
  head: KeyringHead | undefined
): Promise<AuthorizedSenderKeyring | 'invalid' | undefined> {
  const stored = await readKeyringFile(path, pinned, workspaceId, head)
  if (typeof stored === 'object') return stored
  const backup = await readKeyringFile(keyringBackupPath(path), pinned, workspaceId, head)
  if (typeof backup !== 'object') return stored
  console.warn(`[pi-device] relay keyring ${stored ?? 'missing'}; restored the last good copy`)
  writeFileDurably(path, `${JSON.stringify(backup)}\n`)
  return backup
}

async function readKeyringFile(
  path: string,
  pinned: Parameters<typeof verifyAuthorizedSenderKeyring>[0]['pinned'],
  workspaceId: string,
  head: KeyringHead | undefined
): Promise<AuthorizedSenderKeyring | 'invalid' | undefined> {
  const headText = head === undefined ? '' : JSON.stringify(head)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'invalid'
  }
  // Verification is a pure function of the text, the pinned key, the workspace and the head, so
  // the same file text proven against the same key and head is not verified again (each call used
  // to check the signature and hash every entry's key). Any change to the file is a different text.
  const proven = verifiedKeyringFiles.get(path)
  if (
    proven?.text === text &&
    proven.head === headText &&
    proven.workspaceId === workspaceId &&
    proven.pinned.primaryDeviceId === pinned.primaryDeviceId &&
    proven.pinned.keyId === pinned.keyId &&
    proven.pinned.publicKey === pinned.publicKey
  )
    return structuredClone(proven.keyring)
  try {
    // A kept keyring older than the head (its newer revision was lost) does not verify; the
    // newest one is then read again from Adea, which must extend the head.
    const keyring = await verifyAuthorizedSenderKeyring({
      keyring: JSON.parse(text),
      pinned,
      workspaceId,
      ...(head === undefined ? {} : { head }),
    })
    verifiedKeyringFiles.set(path, {
      text,
      head: headText,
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
    head: string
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
 * Keeps an accepted revision: the last-good copy first, then the file, then its head, each written
 * atomically. The copy is therefore never older than the file, and is only read when the file is
 * damaged or gone; the head is never newer than the file, and outlives it.
 */
async function writeKeyring(path: string, keyring: AuthorizedSenderKeyring): Promise<void> {
  const text = `${JSON.stringify(keyring)}\n`
  const head = `${JSON.stringify(await keyringHead(keyring))}\n`
  writeFileDurably(keyringBackupPath(path), text)
  writeFileDurably(path, text)
  writeFileDurably(keyringHeadPath(path), head)
}

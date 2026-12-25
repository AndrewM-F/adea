import type { RuntimeNodeView } from '@adea-ai/db'
import { isReleaseVersion, versionLessThan } from '@adea-ai/app-framework/release-version'
import {
  isPiRelayRecoveryDeviceId,
  KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION,
  SEALED_NAMES_MINIMUM_SOFTWARE_VERSION,
  type PiDeviceRelayPresence,
} from '@adea-ai/types/pi-device-relay'
import {
  AuthorizedSenderKeyringSchema,
  keyringGenesis,
  keyringHead,
  keyringManagers,
  relaySigningKeyId,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

/**
 * The key every machine pins for a workspace's sender keyring: its genesis device, the machine
 * that signed the first keyring. The field names predate managers and stay, because machines and
 * sessions pin exactly these two values. The genesis need not still manage the keyring, or even be
 * paired: managers are proven by the keyring's own certificate chain from it.
 */
export type RelayPrimaryDevice = Readonly<{
  primaryDeviceId: string
  primarySigningPublicKey: string
}>

/**
 * A device that can approve new machines and sessions, as the requester sees it. `online` and
 * `lastSeenAt` come from the relay's presence list, when it has one, so a waiting machine can say
 * that every approver is offline instead of pointing at one that cannot answer.
 */
export type RelayApprover = Readonly<{
  deviceId: string
  name: string
  online?: boolean
  lastSeenAt?: string
}>

/**
 * Before any keyring is stored: the first paired machine (`local_device`) that is still paired and
 * holds a current signing key. That machine signs the first keyring and becomes its genesis.
 */
export function relayPrimaryDevice(nodes: readonly RuntimeNodeView[]): RelayPrimaryDevice | null {
  const ordered = nodes.toSorted((left, right) => left.pairedAt.localeCompare(right.pairedAt))
  for (const node of ordered) {
    if (node.pairingState !== 'paired') continue
    const signing = node.keys.find((key) => key.role === 'signing' && key.retiredAt === null)
    if (!node.controlPlaneRuntimeNodeRefId || !signing) continue
    return Object.freeze({
      primaryDeviceId: node.controlPlaneRuntimeNodeRefId,
      primarySigningPublicKey: signing.publicKey,
    })
  }
  return null
}

/**
 * The workspace's keyring anchor. Once a keyring is stored, its genesis: the genesis entry's key,
 * and only when it is a key one of the workspace's machines proved at pairing (so a stored keyring
 * cannot name an anchor of its own). It stays the same after that machine stops managing or is
 * revoked, so a later answer never moves every machine's pin. Before any keyring, the first paired
 * machine.
 */
export function relayKeyringAnchor(
  nodes: readonly RuntimeNodeView[],
  storedKeyring: unknown
): RelayPrimaryDevice | null {
  const parsed = parsedKeyring(storedKeyring)
  if (parsed) {
    const genesis = keyringGenesis(parsed)
    const entry = parsed.entries.find(
      (candidate) =>
        candidate.kind === 'device' &&
        candidate.deviceId === genesis.deviceId &&
        candidate.senderKeyId === genesis.signingKeyId
    )
    const proved =
      entry !== undefined &&
      nodes.some(
        (node) =>
          node.controlPlaneRuntimeNodeRefId === genesis.deviceId &&
          node.keys.some(
            (key) => key.role === 'signing' && key.publicKey === entry.signingPublicKey
          )
      )
    if (proved)
      return Object.freeze({
        primaryDeviceId: genesis.deviceId,
        primarySigningPublicKey: entry.signingPublicKey,
      })
  }
  return relayPrimaryDevice(nodes)
}

/** The pinned form of an anchor, as the protocol verifies keyrings against it. */
export async function relayAnchorPin(anchor: RelayPrimaryDevice) {
  return {
    primaryDeviceId: anchor.primaryDeviceId,
    keyId: await relaySigningKeyId('device', anchor.primarySigningPublicKey),
    publicKey: anchor.primarySigningPublicKey,
  }
}

/** Verifies a keyring against the anchor; null when it does not verify. */
export async function verifiedRelayKeyring(
  keyring: unknown,
  anchor: RelayPrimaryDevice | null,
  workspaceId: string,
  trusted?: AuthorizedSenderKeyring
): Promise<AuthorizedSenderKeyring | null> {
  if (!anchor || keyring === null || keyring === undefined) return null
  try {
    return await verifyAuthorizedSenderKeyring({
      keyring,
      pinned: await relayAnchorPin(anchor),
      workspaceId,
      ...(trusted === undefined ? {} : { trusted }),
    })
  } catch {
    return null
  }
}

/**
 * The keyring Adea stored, verified against the anchor. Adea stored it only after verifying it
 * against the one before (the publish route), so it is checked from its own head: its signature,
 * entries and the hash links of its manager chain, without walking back past a compacted chain to
 * the genesis key, which a long-lived workspace's keyring no longer carries. Null when it has none
 * or it does not verify.
 */
export async function verifiedStoredRelayKeyring(
  keyring: unknown,
  anchor: RelayPrimaryDevice | null,
  workspaceId: string
): Promise<AuthorizedSenderKeyring | null> {
  if (!anchor || keyring === null || keyring === undefined) return null
  const text = keyringText(keyring)
  if (text === undefined) return verifyStoredRelayKeyring(keyring, anchor, workspaceId)
  // Everything the verification reads is in the key, and nothing else decides its answer.
  const key = `${workspaceId}\n${anchor.primaryDeviceId}\n${anchor.primarySigningPublicKey}\n${text}`
  const known = verifiedStoredKeyrings.get(key)
  if (known) {
    remember(verifiedStoredKeyrings, key, known)
    return known
  }
  const verified = verifyStoredRelayKeyring(keyring, anchor, workspaceId).then((answer) =>
    answer ? deepFreeze(answer) : null
  )
  remember(verifiedStoredKeyrings, key, verified)
  return verified
}

async function verifyStoredRelayKeyring(
  keyring: unknown,
  anchor: RelayPrimaryDevice,
  workspaceId: string
): Promise<AuthorizedSenderKeyring | null> {
  const parsed = AuthorizedSenderKeyringSchema.safeParse(keyring)
  if (!parsed.success) return null
  try {
    return await verifyAuthorizedSenderKeyring({
      keyring: parsed.data,
      pinned: await relayAnchorPin(anchor),
      workspaceId,
      head: await keyringHead(parsed.data),
    })
  } catch {
    return null
  }
}

/*
 * The stored keyring is read and verified again on most relay polls: a machine waiting to be
 * approved asks for the approvers, a session for its denial, a pairing for the anchor. Verifying
 * walks the manager chain (an Ed25519 check per certificate), hashes every entry and the whole
 * keyring twice, and schema-parses it three times; for a workspace whose keyring grew over many
 * sessions and machines that was about 5 ms of isolate CPU per poll, half of what a free-plan
 * Worker may spend on a request. The keyring only changes when a manager publishes a new
 * revision, and its verification is a pure function of the keyring's bytes, the anchor it is
 * pinned to and the workspace: it reads no clock, no database and no request. So the isolate keeps
 * the last few answers, keyed by exactly those inputs, and a new revision is a new key. The
 * keyring holds public keys and signatures only, so sharing an answer between requests (and
 * between members of a workspace, who all read the same keyring) shares nothing secret, and an
 * answer is frozen so no caller can change what the next one gets.
 */
const KEYRING_CACHE_LIMIT = 32
const verifiedStoredKeyrings = new Map<string, Promise<AuthorizedSenderKeyring | null>>()
const parsedKeyrings = new Map<string, AuthorizedSenderKeyring | null>()

/**
 * The keyring as JSON, or undefined when it cannot be written as JSON. Written again on each call
 * (a fraction of a millisecond), so an object a caller changed is never matched by its old bytes.
 */
function keyringText(keyring: unknown): string | undefined {
  if (typeof keyring !== 'object' || keyring === null) return undefined
  try {
    const text = JSON.stringify(keyring)
    return typeof text === 'string' ? text : undefined
  } catch {
    return undefined
  }
}

/** The keyring parsed against its schema, or null when it does not parse; parsed once per text. */
function parsedKeyring(keyring: unknown): AuthorizedSenderKeyring | null {
  const text = keyringText(keyring)
  const known = text === undefined ? undefined : parsedKeyrings.get(text)
  if (known !== undefined) {
    remember(parsedKeyrings, text!, known)
    return known
  }
  const parsed = AuthorizedSenderKeyringSchema.safeParse(keyring)
  const answer = parsed.success ? deepFreeze(parsed.data) : null
  if (text !== undefined) remember(parsedKeyrings, text, answer)
  return answer
}

/** Keeps `value` as the most recently used entry, dropping the least recently used past the limit. */
function remember<V>(cache: Map<string, V>, key: string, value: V) {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > KEYRING_CACHE_LIMIT) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** Forgets every kept keyring answer. For tests. */
export function forgetVerifiedRelayKeyrings() {
  verifiedStoredKeyrings.clear()
  parsedKeyrings.clear()
}

/**
 * Whether every live machine of the verified keyring runs a release that reads a key limited to
 * its own person's machines, so a manager can list a plain member's computer (adea#503). It only
 * decides whether the app offers that: the manager checks the same again before it signs.
 */
export function relayOwnMachinesReady(
  nodes: readonly RuntimeNodeView[],
  keyring: AuthorizedSenderKeyring | null
): boolean {
  return everyMachineRuns(nodes, keyring, KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION)
}

/**
 * Whether every live machine of the verified keyring opens sealed names, so the workspace's
 * devices seal the conversation titles, task text and artifact names they write. A workspace with
 * no keyring has no key to seal them with.
 */
export function relaySealedNamesReady(
  nodes: readonly RuntimeNodeView[],
  keyring: AuthorizedSenderKeyring | null
): boolean {
  return everyMachineRuns(nodes, keyring, SEALED_NAMES_MINIMUM_SOFTWARE_VERSION)
}

function everyMachineRuns(
  nodes: readonly RuntimeNodeView[],
  keyring: AuthorizedSenderKeyring | null,
  minimumVersion: string
): boolean {
  if (!keyring) return false
  return keyring.entries.every((entry) => {
    if (
      entry.kind !== 'device' ||
      entry.revokedAt !== undefined ||
      isPiRelayRecoveryDeviceId(entry.deviceId)
    )
      return true
    const version = nodes.find(
      (node) =>
        node.controlPlaneRuntimeNodeRefId === entry.deviceId && node.pairingState === 'paired'
    )?.softwareVersion
    return (
      version !== undefined &&
      isReleaseVersion(version) &&
      !versionLessThan(version, minimumVersion)
    )
  })
}

/**
 * The devices that can approve a request now, by the names the person gave them: every manager of
 * the verified keyring that is still paired. Before any keyring, the anchor machine alone.
 */
export function relayApprovers(
  nodes: readonly RuntimeNodeView[],
  keyring: AuthorizedSenderKeyring | null,
  anchor: RelayPrimaryDevice | null,
  presence?: readonly PiDeviceRelayPresence[]
): RelayApprover[] {
  const deviceIds = keyring
    ? keyringManagers(keyring).map((manager) => manager.deviceId)
    : anchor
      ? [anchor.primaryDeviceId]
      : []
  return deviceIds.flatMap((deviceId) => {
    // A recovery key manages too, but is never a paired machine, so it is never offered here.
    const node = nodes.find(
      (candidate) =>
        candidate.controlPlaneRuntimeNodeRefId === deviceId && candidate.pairingState === 'paired'
    )
    if (!node) return []
    const seen = presence?.find((machine) => machine.deviceId === deviceId)
    return [
      {
        deviceId,
        name: node.displayName,
        ...(presence === undefined ? {} : { online: seen?.online ?? false }),
        ...(seen?.lastSeenAt ? { lastSeenAt: seen.lastSeenAt } : {}),
      },
    ]
  })
}

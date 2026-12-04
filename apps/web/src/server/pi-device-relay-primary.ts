import type { RuntimeNodeView } from '@adea-ai/db'
import type { PiDeviceRelayPresence } from '@adea-ai/types/pi-device-relay'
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
  const parsed = AuthorizedSenderKeyringSchema.safeParse(storedKeyring)
  if (parsed.success) {
    const genesis = keyringGenesis(parsed.data)
    const entry = parsed.data.entries.find(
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
  const parsed = AuthorizedSenderKeyringSchema.safeParse(keyring)
  if (!anchor || !parsed.success) return null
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

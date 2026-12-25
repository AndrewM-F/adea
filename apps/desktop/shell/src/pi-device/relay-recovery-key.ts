// The recovery key: how the owner approves a new machine when none of their approving machines is
// online (adea#322), or after losing the only one.
//
// It is one more manager of the workspace keyring, listed as a device whose id starts with
// PI_RELAY_RECOVERY_DEVICE_PREFIX. Its signing and encryption keys are expanded from 160 random
// bits that a manager machine shows its person once, as a code to keep somewhere safe; nothing
// stores the code, and Adea only ever sees the two public keys. Managers wrap the content key to it
// like to any device, so whoever holds the code can, from a new machine of theirs:
//   1. sign the next keyring revision with the recovery key, adding that machine as a device and a
//      manager (the keyring accepts a revision any manager signs), and
//   2. open the content key wraps made for the recovery key and wrap them to that machine.
// Using it needs both the code and the owner's sign-in, since only a signed-in member publishes a
// keyring. The relay protocol is unchanged: to every other machine the change reads as one more
// manager approving one more device. Making a new key revokes the old one in the same revision.
import { rmSync } from 'node:fs'

import {
  encodeBase64Url,
  isKeyringManager,
  keyringManagers,
  MAX_KEYRING_MANAGERS,
  relayEncryptionKeyId,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  formatPiRelayRecoveryKey,
  isPiRelayRecoveryDeviceId,
  parsePiRelayRecoveryKey,
  PI_RELAY_RECOVERY_DEVICE_PREFIX,
  PI_RELAY_RECOVERY_KEY_BYTES,
} from '../../../../../packages/types/src/pi-device-relay'

import { contentKeyStatePath, publishContentKeyWraps } from './relay-content-keys'
import {
  commitKeyringChange,
  desktopHeaders,
  deviceSigningKey,
  managedKeyring,
  ownsKeyring,
  pinnedGenesisKey,
  publishContentKeys,
  relayKeyringOutdatedDevices,
  verifiedRelayKeyring,
  type KeyringInput,
} from './relay-keyring'

const DERIVATION_SALT = new TextEncoder().encode('adea-relay-recovery-key-v1')

/** The recovery key's keys, expanded from its code for one workspace. */
export type RelayRecoveryKey = Readonly<{
  deviceId: string
  signer: RelaySigningKeyPair
  /** Raw X25519 private key, base64url, the form the content key wraps open with. */
  encryptionPrivateKey: string
  encryptionPublicKey: string
  /** Raw Ed25519 seed, base64url. */
  signingSeed: string
}>

/**
 * Expands a recovery code into its keys. The workspace is part of the expansion, so one code never
 * names the same keys in two workspaces.
 */
export async function deriveRelayRecoveryKey(
  bytes: Uint8Array,
  workspaceId: string
): Promise<RelayRecoveryKey> {
  if (bytes.byteLength !== PI_RELAY_RECOVERY_KEY_BYTES)
    throw new Error('PI_RELAY_RECOVERY_KEY_INVALID')
  const root = await crypto.subtle.importKey('raw', Uint8Array.from(bytes), 'HKDF', false, [
    'deriveBits',
  ])
  const expand = async (label: string) =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: DERIVATION_SALT,
          info: new TextEncoder().encode(`${workspaceId}:${label}`),
        },
        root,
        256
      )
    )
  const signingSeed = encodeBase64Url(await expand('signing'))
  const encryptionPrivateKey = encodeBase64Url(await expand('encryption'))
  const signer = await relaySigningKeyPairFromSeed('device', signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(encryptionPrivateKey)
  return Object.freeze({
    deviceId: `${PI_RELAY_RECOVERY_DEVICE_PREFIX}${signer.keyId.slice('dpk_'.length, 'dpk_'.length + 16)}`,
    signer,
    encryptionPrivateKey,
    encryptionPublicKey: encryption.publicKey,
    signingSeed,
  })
}

/** The live recovery key of a keyring, if it has one. */
export function relayRecoveryEntry(
  keyring: AuthorizedSenderKeyring
): AuthorizedSenderKey | undefined {
  return keyring.entries.find(
    (entry) =>
      entry.kind === 'device' &&
      entry.revokedAt === undefined &&
      isPiRelayRecoveryDeviceId(entry.deviceId) &&
      isKeyringManager(keyring, entry.senderKeyId)
  )
}

/** Whether the workspace has a recovery key, and whether this machine can make a new one. */
export type RelayRecoveryKeyStatus = Readonly<{
  present: boolean
  /** When the live key was made. */
  createdAt?: string
  /** This machine manages the keyring for its owner, so it can make (or replace) the key. */
  canCreate: boolean
}>

export async function relayRecoveryKeyStatus(
  input: KeyringInput
): Promise<RelayRecoveryKeyStatus | null> {
  let keyring: AuthorizedSenderKeyring
  try {
    keyring = await verifiedRelayKeyring(input)
  } catch {
    return null
  }
  const entry = relayRecoveryEntry(keyring)
  const own = await deviceSigningKey(input.identity)
  return {
    present: entry !== undefined,
    ...(entry ? { createdAt: entry.approvedAt } : {}),
    canCreate: isKeyringManager(keyring, own.keyId) && ownsKeyring(input, keyring),
  }
}

export type RelayRecoveryKeyCreation =
  | Readonly<{ code: string }>
  | 'not_manager'
  | 'not_owner'
  | 'outdated'
  | 'too_many_managers'
  | 'refused'

/**
 * On a manager machine of the keyring's owner: makes a new recovery key and returns its code, to
 * show once. A key made before stops working in the same revision. Like a second manager, the first
 * recovery key turns a version 1 keyring into version 2, so it waits (`outdated`) until every live
 * machine can read one.
 */
export async function createRelayRecoveryKey(
  input: KeyringInput
): Promise<RelayRecoveryKeyCreation> {
  const current = await managedKeyring(input)
  if (typeof current === 'string') return current
  if (!ownsKeyring(input, current.keyring)) return 'not_owner'
  if (
    current.keyring.keyringVersion === 1 &&
    (await relayKeyringOutdatedDevices(input, current.keyring)).length > 0
  )
    return 'outdated'
  const bytes = crypto.getRandomValues(new Uint8Array(PI_RELAY_RECOVERY_KEY_BYTES))
  try {
    const recovery = await deriveRelayRecoveryKey(bytes, current.keyring.workspaceId)
    const encryptionKeyId = await relayEncryptionKeyId(recovery.encryptionPublicKey)
    let refusal: 'too_many_managers' | undefined
    const committed = await commitKeyringChange(input, current, async (keyring, issuedAt) => {
      const replaced = new Set(
        keyring.entries
          .filter(
            (entry) =>
              entry.kind === 'device' &&
              entry.revokedAt === undefined &&
              isPiRelayRecoveryDeviceId(entry.deviceId)
          )
          .map((entry) => entry.senderKeyId)
      )
      const managers = keyringManagers(keyring).filter(
        (manager) => !replaced.has(manager.signingKeyId)
      )
      if (managers.length >= MAX_KEYRING_MANAGERS) {
        refusal = 'too_many_managers'
        return null
      }
      return {
        entries: [
          ...keyring.entries.map((entry) =>
            replaced.has(entry.senderKeyId) ? { ...entry, revokedAt: issuedAt } : entry
          ),
          {
            senderKeyId: recovery.signer.keyId,
            kind: 'device' as const,
            principalId: input.pairing.relay.principalId,
            deviceId: recovery.deviceId,
            signingPublicKey: recovery.signer.publicKey,
            encryptionKeyId,
            encryptionPublicKey: recovery.encryptionPublicKey,
            approvedAt: issuedAt,
          },
        ],
        managers: [
          ...managers,
          {
            deviceId: recovery.deviceId,
            signingKeyId: recovery.signer.keyId,
            signingPublicKey: recovery.signer.publicKey,
          },
        ],
      }
    })
    if (refusal) return refusal
    if (committed === 'not_manager') return committed
    // Adea may have kept the revision and only its answer was lost: the old key is revoked then,
    // so this code must be shown.
    const made =
      committed === 'refused'
        ? await keptRevision(input, current.signer, recovery.signer.keyId)
        : committed
    if (!made) return 'refused'
    // The recovery key receives the content key like any device; a refusal here is retried by
    // the next wrap round every manager runs.
    await publishContentKeys(input, made).catch(() => 'refused')
    return { code: formatPiRelayRecoveryKey(bytes) }
  } finally {
    bytes.fill(0)
  }
}

/** After a publication without a clear answer: the keyring as Adea has it, if it lists the key. */
async function keptRevision(
  input: KeyringInput,
  signer: RelaySigningKeyPair,
  managerKeyId: string
) {
  const keyring = await verifiedRelayKeyring(input).catch(() => undefined)
  return keyring && isKeyringManager(keyring, managerKeyId) ? { signer, keyring } : undefined
}

export type RelayRecoveryKeyUse =
  | 'approved'
  | 'manager'
  | 'invalid'
  | 'no_match'
  | 'not_owner'
  | 'unavailable'
  | 'refused'

/**
 * On a machine waiting for approval: approves it with the recovery key its person typed. Signs the
 * next keyring revision with the recovery key, adding this machine as a device and a manager, then
 * wraps the content key versions the recovery key holds to it, so it reads history at once.
 * `no_match`: the code is not this workspace's recovery key (or it was replaced). `refused` also
 * when the machine was approved but not yet handed the content key: typing the code again does.
 */
export async function useRelayRecoveryKey(
  input: KeyringInput & Readonly<{ code: string; wait?: (ms: number) => Promise<unknown> }>
): Promise<RelayRecoveryKeyUse> {
  const bytes = parsePiRelayRecoveryKey(input.code)
  if (!bytes) return 'invalid'
  let keyring: AuthorizedSenderKeyring
  try {
    keyring = await verifiedRelayKeyring(input)
  } catch {
    bytes.fill(0)
    return 'unavailable'
  }
  let recovery: RelayRecoveryKey
  try {
    recovery = await deriveRelayRecoveryKey(bytes, keyring.workspaceId)
  } finally {
    bytes.fill(0)
  }
  if (!isKeyringManager(keyring, recovery.signer.keyId)) return 'no_match'
  const own = await deviceSigningKey(input.identity)
  if (isKeyringManager(keyring, own.keyId)) {
    // An earlier try may have approved this machine and stopped before the content key.
    await handContentKeys(input, recovery, keyring)
    return 'manager'
  }
  // Managers are the owner's own machines; another member's machine waits for a manager.
  if (!ownsKeyring(input, keyring)) return 'not_owner'
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    input.identity.relaySecrets.encryptionPrivateKey
  )
  const encryptionKeyId = await relayEncryptionKeyId(encryption.publicKey)
  const committed = await commitKeyringChange(
    input,
    { signer: recovery.signer, keyring },
    async (latest, issuedAt) => {
      if (!isKeyringManager(latest, recovery.signer.keyId)) return null
      const managers = keyringManagers(latest)
      if (managers.some((manager) => manager.signingKeyId === own.keyId)) return null
      if (managers.length >= MAX_KEYRING_MANAGERS) return null
      const listed = latest.entries.find(
        (entry) => entry.senderKeyId === own.keyId && entry.revokedAt === undefined
      )
      // A revoked key of this machine stays revoked: it pairs again with a new key instead.
      if (latest.entries.some((entry) => entry.senderKeyId === own.keyId && entry.revokedAt))
        return null
      return {
        entries: listed
          ? latest.entries
          : [
              ...latest.entries,
              {
                senderKeyId: own.keyId,
                kind: 'device' as const,
                principalId: input.pairing.relay.principalId,
                deviceId: input.pairing.runtimeNodeRefId,
                signingPublicKey: own.publicKey,
                encryptionKeyId,
                encryptionPublicKey: encryption.publicKey,
                approvedAt: issuedAt,
              },
            ],
        managers: [
          ...managers,
          {
            deviceId: input.pairing.runtimeNodeRefId,
            signingKeyId: own.keyId,
            signingPublicKey: own.publicKey,
          },
        ],
      }
    }
  )
  const approved =
    committed === 'refused' ? await keptRevision(input, recovery.signer, own.keyId) : committed
  if (!approved || approved === 'not_manager') return 'refused'
  if (!isKeyringManager(approved.keyring, own.keyId)) return 'no_match'
  return (await handContentKeys(input, recovery, approved.keyring)) ? 'approved' : 'refused'
}

/** Pauses before another try to hand over the content key. */
const HANDOVER_RETRY_MS = [1_000, 3_000] as const

/**
 * Hands this machine the content key the recovery key holds. With every approving machine lost,
 * nothing else ever could, so a failed round is tried again. It runs as the recovery key, on a
 * state file of its own that is dropped afterwards; from then on this machine wraps as itself.
 */
async function handContentKeys(
  input: Parameters<typeof useRelayRecoveryKey>[0],
  recovery: RelayRecoveryKey,
  keyring: AuthorizedSenderKeyring
): Promise<boolean> {
  const statePath = `${contentKeyStatePath(input.statePath)}.recovery`
  const wait = input.wait ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const pinned = await pinnedGenesisKey(input.pairing)
  try {
    for (let attempt = 0; ; attempt += 1) {
      const handed = await publishContentKeyWraps({
        cloudOrigin: input.cloudOrigin,
        workspaceId: input.workspaceId,
        headers: desktopHeaders(input),
        identity: {
          relaySecrets: {
            signingSeed: recovery.signingSeed,
            encryptionPrivateKey: recovery.encryptionPrivateKey,
          },
          contentKeySeed: '',
        },
        keyring,
        signer: recovery.signer,
        pinned,
        statePath,
        ...(input.now ? { now: input.now } : {}),
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      }).catch(() => 'refused' as const)
      if (handed !== 'refused') return true
      const pause = HANDOVER_RETRY_MS[attempt]
      if (pause === undefined) return false
      await wait(pause)
    }
  } finally {
    rmSync(statePath, { force: true })
  }
}

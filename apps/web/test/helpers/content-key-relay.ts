import { generateContentKey, wrapContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  appendManagerCertificate,
  certifyKeyringManagers,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  keyringDigest,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKey,
  type AuthorizedSenderKeyring,
  type KeyringManagerCertificate,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { handleRelayObjectRequest, PiDeviceRelayHub } from '../../src/server/pi-device-relay'

export const CONTENT_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const AT = '2026-10-31T00:00:00.000Z'
const accept = (() => ({ client: {}, server: { send() {}, close() {} } })) as never

/** The real relay object over an in-memory store, called through its own requests. */
export function contentKeyRelay(stored = new Map<string, unknown>()) {
  const hub = new PiDeviceRelayHub(
    {
      getWebSockets: () => [],
      acceptWebSocket: () => {},
      storage: {
        get: async (key: string) => structuredClone(stored.get(key)),
        put: async (key: string, value: unknown) => {
          stored.set(key, structuredClone(value))
        },
        delete: async (key: string) => stored.delete(key),
        list: async () => new Map<string, unknown>(),
      },
    },
    1_000,
    () => 0
  )
  const call = (path: string, init?: RequestInit) =>
    handleRelayObjectRequest(
      hub,
      new Request(`https://pi-device-relay.invalid${path}`, init),
      accept
    )
  return {
    hub,
    stored,
    keep: (keyring: AuthorizedSenderKeyring) =>
      hub.publishKeyring(JSON.stringify(keyring), keyring.revision),
    publish: async (wraps: readonly unknown[], creates?: number) =>
      (
        await call(
          `/content-keys?workspace=${CONTENT_WORKSPACE}${creates === undefined ? '' : `&creates=${creates}`}`,
          { method: 'POST', body: JSON.stringify({ wraps }) }
        )
      ).status,
    read: async (recipientKeyId: string) => {
      const answer = await call(`/content-keys?recipient=${recipientKeyId}`)
      return ((await answer.json()) as { wraps: { ckv: number }[] }).wraps
    },
  }
}

export type KeyHolder = Readonly<{
  signing: RelaySigningKeyPair
  encryption: Awaited<ReturnType<typeof generateRelayEncryptionKeyPair>>
  entry: AuthorizedSenderKey
}>

/** A keyring member: a machine when `deviceId` is given, else a browser or phone session. */
export async function keyHolder(
  deviceId?: string,
  keys: Partial<Pick<KeyHolder, 'signing' | 'encryption'>> = {}
): Promise<KeyHolder> {
  const signing =
    keys.signing ?? (await generateRelaySigningKeyPair(deviceId ? 'device' : 'session'))
  const encryption = keys.encryption ?? (await generateRelayEncryptionKeyPair())
  return {
    signing,
    encryption,
    entry: {
      senderKeyId: signing.keyId,
      kind: deviceId ? 'device' : 'session',
      principalId: 'user:user-1',
      ...(deviceId ? { deviceId } : {}),
      signingPublicKey: signing.publicKey,
      encryptionKeyId: encryption.keyId,
      encryptionPublicKey: encryption.publicKey,
      approvedAt: AT,
    },
  }
}

/** A version 1 keyring, which its one primary signs. */
export const primaryKeyring = (
  primary: KeyHolder,
  revision: number,
  entries: readonly AuthorizedSenderKey[]
) =>
  signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: CONTENT_WORKSPACE,
      revision,
      issuedAt: AT,
      primaryDeviceId: primary.entry.deviceId!,
      primarySigningKeyId: primary.signing.keyId,
      entries: [primary.entry, ...entries],
    },
    primary.signing
  )

/** The next keyring after `previous`, with these managers; `signer` managed the one before. */
export async function managedKeyring(
  previous: AuthorizedSenderKeyring,
  signer: KeyHolder,
  managers: readonly KeyHolder[],
  entries: readonly AuthorizedSenderKey[]
) {
  const revision = previous.revision + 1
  const certificate: KeyringManagerCertificate = await certifyKeyringManagers({
    keyring: previous,
    revision,
    managers: managers.map(({ signing, entry }) => ({
      deviceId: entry.deviceId!,
      signingKeyId: signing.keyId,
      signingPublicKey: signing.publicKey,
    })),
    signer: signer.signing,
  })
  const genesis =
    previous.keyringVersion === 2
      ? { deviceId: previous.genesisDeviceId, keyId: previous.genesisSigningKeyId }
      : { deviceId: previous.primaryDeviceId, keyId: previous.primarySigningKeyId }
  return signAuthorizedSenderKeyring(
    {
      keyringVersion: 2,
      workspaceId: CONTENT_WORKSPACE,
      revision,
      previousKeyringDigest: await keyringDigest(previous),
      issuedAt: AT,
      genesisDeviceId: genesis.deviceId,
      genesisSigningKeyId: genesis.keyId,
      signerKeyId: signer.signing.keyId,
      managerChain: appendManagerCertificate(
        previous.keyringVersion === 2 ? previous.managerChain : [],
        certificate
      ),
      entries: [...entries],
    },
    signer.signing
  )
}

/** A version's wrap for one member, signed by `signer`, as a desktop makes it. */
export const signedWrap = async (
  keyring: AuthorizedSenderKeyring,
  signer: KeyHolder,
  recipient: KeyHolder,
  ckv: number
) =>
  wrapContentKey({
    contentKey: await generateContentKey(ckv),
    keyring,
    recipientKeyId: recipient.signing.keyId,
    signer: signer.signing,
    now: new Date(AT),
  })

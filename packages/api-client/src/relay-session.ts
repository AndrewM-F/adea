import {
  encodeBase64Url,
  generateRelayEncryptionKeyPair,
  generateRelaySigningKeyPair,
  openAuthenticatedRelayResult,
  sealAuthenticatedRelayCommand,
  verifyAuthorizedSenderKeyring,
  type AuthenticatedRelayCommandEnvelope,
  type AuthorizedSenderKeyring,
  type RelayEncryptionKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import { unwrapContentKey, type ContentKey } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
  type PiRelaySessionApproval,
} from '@adea-ai/types/pi-device-relay'

/** This browser's relay signing key. The private half is a non-extractable WebCrypto key. */
export type RelaySessionKey = Readonly<{ keyId: string; publicKey: string; privateKey: CryptoKey }>

/** The primary device this session trusts, pinned after its person compared fingerprints. */
export type RelayPinnedPrimary = Readonly<{
  workspaceId: string
  primaryDeviceId: string
  keyId: string
  publicKey: string
  /** The newest keyring revision seen, so an older keyring is never trusted again. */
  revision: number
}>

export type RelaySessionRecord = Readonly<{
  key: RelaySessionKey
  /** The X25519 key the primary device wraps the workspace content key to. */
  encryption: RelayEncryptionKeyPair
  primary?: RelayPinnedPrimary
}>

/** Where one workspace's session key and pinned primary device live in this browser. */
export interface RelaySessionStore {
  load(): Promise<RelaySessionRecord | undefined>
  save(record: RelaySessionRecord): Promise<void>
}

export type RelaySessionApprovalState =
  | Readonly<{ state: 'pending' }>
  /** The key is in a keyring from a primary device this session has not pinned yet. */
  | Readonly<{
      state: 'confirm_primary'
      primaryFingerprint: string
      keyring: AuthorizedSenderKeyring
    }>
  | Readonly<{ state: 'approved'; keyring: AuthorizedSenderKeyring }>
  | Readonly<{ state: 'revoked' }>

export type RelaySealedCommand = Readonly<{
  envelope: AuthenticatedRelayCommandEnvelope
  /** Opens the machine's sealed answer; only this command's return key can. */
  open(result: unknown): Promise<Uint8Array>
}>

export class RelaySessionError extends Error {
  constructor(readonly code: 'RELAY_PRIMARY_CHANGED' | 'RELAY_SESSION_NOT_APPROVED') {
    super(code)
    this.name = 'RelaySessionError'
  }
}

/** The primary device's own entry in a keyring it claims to have signed. */
function primaryEntry(keyring: unknown) {
  const value = keyring as Partial<AuthorizedSenderKeyring> | null
  const entry = value?.entries?.find(
    (candidate) =>
      candidate.senderKeyId === value.primarySigningKeyId &&
      candidate.kind === 'device' &&
      candidate.deviceId === value.primaryDeviceId
  )
  return entry && typeof value?.workspaceId === 'string' ? { keyring: value, entry } : undefined
}

/**
 * One signed-in session's end of the device relay. The session signs every command with its own
 * key, which the workspace's primary device approved; Adea only carries the sealed envelope. Its
 * person compares two fingerprints once: this session's key on the primary device, and the primary
 * device's key here. After that, the session trusts only keyrings that primary device signed, and
 * seals each command to the target machine's key with a fresh return key for the answer.
 */
export function createRelaySession(options: {
  request: <T>(path: string, init: RequestInit) => Promise<T>
  /** The Adea workspace. */
  workspaceId: string
  store: RelaySessionStore
  now?: () => Date
}) {
  const now = options.now ?? (() => new Date())
  const base = `/v1/workspaces/${encodeURIComponent(options.workspaceId)}/relay`

  async function record(): Promise<RelaySessionRecord> {
    const stored = await options.store.load()
    if (stored) return stored
    const pair = await generateRelaySigningKeyPair('session')
    const created = {
      key: { keyId: pair.keyId, publicKey: pair.publicKey, privateKey: pair.privateKey },
      encryption: await generateRelayEncryptionKeyPair(),
    }
    await options.store.save(created)
    return created
  }

  async function storedKeyring(): Promise<unknown> {
    const answer = await options.request<{ keyring: unknown }>(`${base}/keyring`, { method: 'GET' })
    return answer.keyring
  }

  /** Verifies a keyring against the pinned primary device and records its revision. */
  async function trusted(current: RelaySessionRecord, keyring: unknown) {
    const primary = current.primary!
    let verified: AuthorizedSenderKeyring
    try {
      verified = await verifyAuthorizedSenderKeyring({
        keyring,
        workspaceId: primary.workspaceId,
        pinned: primary,
        minimumRevision: primary.revision,
      })
    } catch {
      throw new RelaySessionError('RELAY_PRIMARY_CHANGED')
    }
    if (verified.revision > primary.revision)
      await options.store.save({ ...current, primary: { ...primary, revision: verified.revision } })
    return verified
  }

  const session = {
    /** This session's key and the fingerprint its person compares on the primary device. */
    async identity() {
      const { key } = await record()
      return {
        keyId: key.keyId,
        publicKey: key.publicKey,
        fingerprint: await piRelayKeyFingerprint(key.publicKey),
      }
    },

    /** Whether this session already trusts a primary device, without making a key or a request. */
    async pinned(): Promise<boolean> {
      return (await options.store.load())?.primary !== undefined
    },

    /** Asks the primary device to approve this session's key. */
    async requestApproval(label: string): Promise<PiRelaySessionApproval> {
      const { key, encryption } = await record()
      const signature = new Uint8Array(
        await crypto.subtle.sign(
          'Ed25519',
          key.privateKey,
          piRelayEncryptionKeySigningInput(key.publicKey, encryption.publicKey)
        )
      )
      return options.request<PiRelaySessionApproval>(`${base}/session-approvals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label,
          signingPublicKey: key.publicKey,
          encryptionPublicKey: encryption.publicKey,
          encryptionKeySignature: encodeBase64Url(signature),
        }),
      })
    },

    /** Where this session's approval stands in the newest keyring. */
    async approval(): Promise<RelaySessionApprovalState> {
      const current = await record()
      const keyring = await storedKeyring()
      if (keyring === null || keyring === undefined) return { state: 'pending' }
      if (!current.primary) {
        const claimed = primaryEntry(keyring)
        if (!claimed) return { state: 'pending' }
        let verified: AuthorizedSenderKeyring
        try {
          verified = await verifyAuthorizedSenderKeyring({
            keyring,
            workspaceId: claimed.keyring.workspaceId!,
            pinned: {
              primaryDeviceId: claimed.entry.deviceId!,
              keyId: claimed.entry.senderKeyId,
              publicKey: claimed.entry.signingPublicKey,
            },
          })
        } catch {
          return { state: 'pending' }
        }
        if (!verified.entries.some((entry) => entry.senderKeyId === current.key.keyId))
          return { state: 'pending' }
        return {
          state: 'confirm_primary',
          primaryFingerprint: await piRelayKeyFingerprint(claimed.entry.signingPublicKey),
          keyring: verified,
        }
      }
      const verified = await trusted(current, keyring)
      const own = verified.entries.find((entry) => entry.senderKeyId === current.key.keyId)
      if (!own) return { state: 'pending' }
      if (own.revokedAt !== undefined && Date.parse(own.revokedAt) <= now().getTime())
        return { state: 'revoked' }
      return { state: 'approved', keyring: verified }
    },

    /**
     * Pins the primary device that signed this keyring. Call it only after the person confirmed
     * that the fingerprint shown here matches the one the primary device shows.
     */
    async trustPrimary(keyring: AuthorizedSenderKeyring): Promise<void> {
      const current = await record()
      const claimed = primaryEntry(keyring)
      if (!claimed) throw new RelaySessionError('RELAY_SESSION_NOT_APPROVED')
      const primary = {
        workspaceId: keyring.workspaceId,
        primaryDeviceId: claimed.entry.deviceId!,
        keyId: claimed.entry.senderKeyId,
        publicKey: claimed.entry.signingPublicKey,
        revision: keyring.revision,
      }
      if (
        current.primary &&
        (current.primary.keyId !== primary.keyId ||
          current.primary.primaryDeviceId !== primary.primaryDeviceId)
      )
        throw new RelaySessionError('RELAY_PRIMARY_CHANGED')
      await trusted({ ...current, primary }, keyring)
      await options.store.save({ ...current, primary })
    },

    /**
     * The workspace content key versions the pinned primary device wrapped to this session, newest
     * first. A wrap the primary did not sign, or one for another session, is skipped.
     */
    async contentKeys(): Promise<readonly ContentKey[]> {
      const current = await record()
      if (!current.primary) throw new RelaySessionError('RELAY_SESSION_NOT_APPROVED')
      const { wraps } = await options.request<{ wraps: readonly unknown[] }>(
        `${base}/content-keys/${encodeURIComponent(current.key.keyId)}`,
        { method: 'GET' }
      )
      const keys: ContentKey[] = []
      for (const wrap of Array.isArray(wraps) ? wraps : []) {
        try {
          keys.push(
            await unwrapContentKey({
              wrap,
              pinned: current.primary,
              workspaceId: current.primary.workspaceId,
              recipientKeyId: current.key.keyId,
              encryptionPrivateKey: current.encryption.privateKey,
            })
          )
        } catch {
          // Not the pinned primary's word for this session; never a key to seal or open with.
        }
      }
      return keys.toSorted((a, b) => b.ckv - a.ckv)
    },

    /** Seals one command to a machine in the trusted keyring. */
    async sealCommand(input: {
      keyring: AuthorizedSenderKeyring
      targetDeviceId: string
      commandId: string
      payloadType: AuthenticatedRelayCommandEnvelope['payloadType']
      payloadSchemaVersion: number
      plaintext: Uint8Array
      lifetimeMs?: number
    }): Promise<RelaySealedCommand> {
      const current = await record()
      if (!current.primary) throw new RelaySessionError('RELAY_SESSION_NOT_APPROVED')
      const keyring = await trusted(current, input.keyring)
      const own = keyring.entries.find((entry) => entry.senderKeyId === current.key.keyId)
      const target = keyring.entries.find(
        (entry) => entry.kind === 'device' && entry.deviceId === input.targetDeviceId
      )
      const at = now()
      if (
        !own ||
        (own.revokedAt !== undefined && Date.parse(own.revokedAt) <= at.getTime()) ||
        !target?.encryptionKeyId ||
        !target.encryptionPublicKey
      )
        throw new RelaySessionError('RELAY_SESSION_NOT_APPROVED')
      const returnKey = await generateRelayEncryptionKeyPair()
      const envelope = await sealAuthenticatedRelayCommand({
        workspaceId: keyring.workspaceId,
        targetDeviceId: input.targetDeviceId,
        commandId: input.commandId,
        payloadType: input.payloadType,
        payloadSchemaVersion: input.payloadSchemaVersion,
        issuedAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + (input.lifetimeMs ?? 5 * 60_000)).toISOString(),
        plaintext: input.plaintext,
        recipient: { keyId: target.encryptionKeyId, publicKey: target.encryptionPublicKey },
        sender: {
          keyId: current.key.keyId,
          principalId: own.principalId,
          privateKey: current.key.privateKey,
        },
        returnKey,
      })
      return {
        envelope,
        async open(result) {
          const opened = await openAuthenticatedRelayResult({
            envelope: result,
            command: envelope,
            keyring,
            returnPrivateKey: returnKey.privateKey,
            now: now(),
          })
          return opened.plaintext
        },
      }
    },
  }
  return session
}

/**
 * A session record as IndexedDB holds it. The encryption private key, which opens the content keys
 * wrapped to this session, is kept only sealed under a non-extractable AES-GCM key stored with it,
 * so script that reads this origin's storage never gets the key itself.
 */
export type StoredRelaySessionRecord = Readonly<{
  key: RelaySessionKey
  encryption: Readonly<{
    keyId: string
    publicKey: string
    iv: Uint8Array<ArrayBuffer>
    sealed: Uint8Array<ArrayBuffer>
  }>
  wrappingKey: CryptoKey
  primary?: RelayPinnedPrimary
}>

const storedKeyBinding = (workspaceId: string, keyId: string) =>
  new TextEncoder().encode(`adea-relay-session-key:v1\u0000${workspaceId}\u0000${keyId}`)

/** Seals a session record's encryption private key for storage. */
export async function sealStoredRelaySession(
  workspaceId: string,
  record: RelaySessionRecord
): Promise<StoredRelaySessionRecord> {
  const wrappingKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const { keyId, publicKey, privateKey } = record.encryption
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: storedKeyBinding(workspaceId, keyId) },
      wrappingKey,
      new TextEncoder().encode(privateKey)
    )
  )
  return { ...record, encryption: { keyId, publicKey, iv, sealed }, wrappingKey }
}

/**
 * Opens a stored session record. A record that holds no sealed key, such as one written before
 * keys were sealed, or one that does not open, is no record: the session starts over and asks its
 * main machine for approval again.
 */
export async function openStoredRelaySession(
  workspaceId: string,
  stored: unknown
): Promise<RelaySessionRecord | undefined> {
  const candidate = stored as Partial<StoredRelaySessionRecord> | undefined
  const encryption = candidate?.encryption
  if (
    !candidate?.key ||
    !(candidate.wrappingKey instanceof CryptoKey) ||
    !(encryption?.iv instanceof Uint8Array) ||
    !(encryption.sealed instanceof Uint8Array)
  )
    return undefined
  try {
    const privateKey = new TextDecoder().decode(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: encryption.iv,
          additionalData: storedKeyBinding(workspaceId, encryption.keyId),
        },
        candidate.wrappingKey,
        encryption.sealed
      )
    )
    const { wrappingKey: _wrappingKey, ...record } = candidate as StoredRelaySessionRecord
    return {
      ...record,
      encryption: { keyId: encryption.keyId, publicKey: encryption.publicKey, privateKey },
    }
  } catch {
    return undefined
  }
}

/**
 * Keeps each workspace's session record in IndexedDB. The signing key is non-extractable, and the
 * encryption private key is stored only sealed.
 */
export function indexedDbRelaySessionStore(
  workspaceId: string,
  factory: IDBFactory = globalThis.indexedDB
): RelaySessionStore {
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const opening = factory.open('adea-relay-session', 1)
      opening.addEventListener('upgradeneeded', () => opening.result.createObjectStore('sessions'))
      opening.addEventListener('success', () => resolve(opening.result))
      opening.addEventListener('error', () => reject(opening.error))
    })
  const run = async <T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest) => {
    const database = await open()
    try {
      return await new Promise<T>((resolve, reject) => {
        const request = use(database.transaction('sessions', mode).objectStore('sessions'))
        request.addEventListener('success', () => resolve(request.result as T))
        request.addEventListener('error', () => reject(request.error))
      })
    } finally {
      database.close()
    }
  }
  return {
    load: async () =>
      openStoredRelaySession(
        workspaceId,
        await run<unknown>('readonly', (store) => store.get(workspaceId))
      ),
    save: async (record) => {
      const stored = await sealStoredRelaySession(workspaceId, record)
      await run('readwrite', (store) => store.put(stored, workspaceId))
    },
  }
}

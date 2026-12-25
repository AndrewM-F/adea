import {
  decodeBase64Url,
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
import { contentKeyWrapSigners } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  parsePiRelayApprovers,
  piRelayEncryptionKeySigningInput,
  piRelayKeyFingerprint,
  type PiRelayApprover,
  type PiRelaySessionApproval,
} from '@adea-ai/types/pi-device-relay'

import { isRecord } from './record.js'
import { unwrapSyncContentKeys, type SyncContentKey } from './device-sync.js'

/** This browser's relay signing key. The private half is a non-extractable WebCrypto key. */
export type RelaySessionKey = Readonly<{ keyId: string; publicKey: string; privateKey: CryptoKey }>

/**
 * The workspace key this session trusts, pinned after its person compared fingerprints: the
 * genesis device's. The field names predate managers and are kept, as stored records carry them.
 */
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
  /** Keeps a first record, or answers the one another tab kept meanwhile. */
  create?(record: RelaySessionRecord): Promise<RelaySessionRecord>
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
  /**
   * The command as a queued command keeps it across a reload: its sealed envelope, and its return
   * key with the caller's `context` wrapped under this session's key. Nothing in it is readable.
   */
  keep(context: Record<string, unknown>): Promise<RelayKeptCommand>
}>

/** A queued command as this browser keeps it: ciphertext, and wrapped key material. */
export type RelayKeptCommand = Readonly<{
  envelope: AuthenticatedRelayCommandEnvelope
  /** AES-GCM over the return key and context, bound to the command id. */
  wrapped: Readonly<{ iv: string; ciphertext: string }>
}>

/** A kept command's answer, opened: the machine's plaintext, when it answered, and the context. */
export type RelayKeptAnswer = Readonly<{
  plaintext: Uint8Array
  /** When the machine sealed its answer, as its signed result says. */
  answeredAt: string
  context: Record<string, unknown>
}>

const KEPT_KEY_INFO = new TextEncoder().encode('adea-relay-kept-command/v1')

/** How long sealed calls reuse one read of the keyring. */
export const KEPT_KEYRING_MS = 60_000

/** A read that something a person did waits for: the client never holds it back (`busy-backoff`). */
const URGENT_READ = { method: 'GET', priority: 'high' } as const

export class RelaySessionError extends Error {
  constructor(
    readonly code:
      | 'RELAY_PRIMARY_CHANGED'
      | 'RELAY_SESSION_NOT_APPROVED'
      | 'RELAY_KEYRING_UNAVAILABLE'
  ) {
    super(code)
    this.name = 'RelaySessionError'
  }
}

/**
 * The genesis device's own entry in a keyring that claims it: the device every machine of the
 * workspace pins (a version 1 keyring's primary). A session pins the same device, whichever
 * manager device approved it.
 */
function primaryEntry(keyring: unknown) {
  const value = keyring as
    | (Partial<AuthorizedSenderKeyring> & {
        primaryDeviceId?: string
        primarySigningKeyId?: string
        genesisDeviceId?: string
        genesisSigningKeyId?: string
      })
    | null
  const deviceId = value?.keyringVersion === 2 ? value.genesisDeviceId : value?.primaryDeviceId
  const keyId = value?.keyringVersion === 2 ? value.genesisSigningKeyId : value?.primarySigningKeyId
  const entry = value?.entries?.find(
    (candidate) =>
      candidate.senderKeyId === keyId &&
      candidate.kind === 'device' &&
      candidate.deviceId === deviceId
  )
  return entry && typeof value?.workspaceId === 'string' ? { keyring: value, entry } : undefined
}

async function freshRecord(): Promise<RelaySessionRecord> {
  const pair = await generateRelaySigningKeyPair('session')
  return {
    key: { keyId: pair.keyId, publicKey: pair.publicKey, privateKey: pair.privateKey },
    encryption: await generateRelayEncryptionKeyPair(),
  }
}

/**
 * One signed-in session's end of the device relay. The session signs every command with its own
 * key, which one of the workspace's manager devices approved; Adea only carries the sealed
 * envelope. Its person compares two fingerprints once: this session's key on that device, and the
 * workspace key here (its genesis device's). After that, the session trusts only keyrings whose
 * manager chain starts at that key, and seals each command to the target machine's key with a
 * fresh return key for the answer.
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

  /**
   * First calls that race share one creation, so the session never makes two keys and keeps only
   * the last. A kept record is read fresh each time: another tab may have pinned a primary since.
   */
  let creating: Promise<RelaySessionRecord> | undefined

  async function create(): Promise<RelaySessionRecord> {
    const stored = await options.store.load()
    if (stored) return stored
    const created = await freshRecord()
    if (options.store.create) return options.store.create(created)
    await options.store.save(created)
    return created
  }

  /**
   * A new key for a session whose key was removed: a removed key is never listed again, so asking
   * with it could not succeed. The workspace key the person confirmed here stays pinned.
   */
  async function renewed(removed: RelaySessionRecord): Promise<RelaySessionRecord> {
    const next = { ...(await freshRecord()), primary: removed.primary }
    await options.store.save(next)
    return next
  }

  async function record(): Promise<RelaySessionRecord> {
    const stored = await options.store.load()
    if (stored) return stored
    creating ??= create().finally(() => {
      creating = undefined
    })
    return creating
  }

  /** The last stored keyring read from a server that guards its reuse; see `keptKeyring`. */
  let lastRead: Readonly<{ keyring: unknown; readAt: number }> | undefined

  async function storedKeyring(urgent?: boolean): Promise<unknown> {
    const readAt = now().getTime()
    const answer = await options.request<{ keyring: unknown; guarded?: unknown }>(
      `${base}/keyring`,
      urgent ? URGENT_READ : { method: 'GET' }
    )
    lastRead = answer.guarded === true ? { keyring: answer.keyring, readAt } : undefined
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
      await options.store.save({
        ...current,
        primary: { ...primary, revision: verified.revision },
      })
    return verified
  }

  /**
   * The key that wraps this session's queued commands: derived from the session's own encryption
   * key, so it is never stored, it cannot be exported, and a new session key orphans old commands.
   */
  async function keptKey(current: RelaySessionRecord) {
    const material = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(decodeBase64Url(current.encryption.privateKey)),
      'HKDF',
      false,
      ['deriveKey']
    )
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new TextEncoder().encode(options.workspaceId),
        info: KEPT_KEY_INFO,
      },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    )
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

    /**
     * The workspace's code, as this session trusts it: the fingerprint of the genesis device it
     * pinned. Null until it pinned one, so a code is never shown that nobody confirmed here.
     */
    async workspaceCode(): Promise<string | null> {
      const { primary } = await record()
      return primary ? piRelayKeyFingerprint(primary.publicKey) : null
    },

    /**
     * The devices that can approve this session now, by the names the person gave them; empty when
     * Adea cannot say. Any one of them approves; the first answer counts.
     */
    async approvers(): Promise<PiRelayApprover[]> {
      const answer = await options
        .request<unknown>(`${base}/keyring?approvers=1`, { method: 'GET' })
        .catch(() => null)
      return parsePiRelayApprovers(answer)
    },

    /**
     * Whether a plain member's own computer can be approved in this workspace now; false when Adea
     * cannot say.
     */
    async ownMachines(): Promise<boolean> {
      const answer = await options
        .request<{ ownMachines?: unknown } | null>(`${base}/keyring?approvers=1`, { method: 'GET' })
        .catch(() => null)
      return answer?.ownMachines === true
    },

    /** Whether this session already trusts the workspace key, without making a key or a request. */
    async pinned(): Promise<boolean> {
      return (await options.store.load())?.primary !== undefined
    },

    /**
     * Asks the workspace's manager devices to approve this session's key, or a new one when this
     * key was removed. Someone still has to approve it there, so a removal holds until they do.
     */
    async requestApproval(label: string): Promise<PiRelaySessionApproval> {
      let asking = await record()
      if (asking.primary && (await session.approval(true).catch(() => null))?.state === 'revoked')
        asking = await renewed(asking)
      const { key, encryption } = asking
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

    /** Where this session's approval stands in the newest keyring; `urgent` for a person's action. */
    async approval(urgent?: boolean): Promise<RelaySessionApprovalState> {
      return session.approvalOf(await storedKeyring(urgent))
    },

    /**
     * The keyring {@link approval} last read, for a sealed call that names its revision to the
     * relay, or null when the call must read it first: there is none, it is a minute old, this
     * server does not check the revision, or it no longer verifies or approves this session. That
     * includes a copy older than the revision this browser has seen since, in another window or in
     * the machine picker: it is dropped, and the keyring read in its place is verified in full, so
     * a rolled back or foreign one is still refused. The relay refuses a call sealed under any but
     * the newest keyring (`RELAY_KEYRING_STALE`) before a machine sees it, so a revocation applies
     * as soon as it does to a call that reads first.
     */
    async keptKeyring(): Promise<AuthorizedSenderKeyring | null> {
      const kept = lastRead
      const age = kept ? now().getTime() - kept.readAt : Number.NaN
      if (!kept || !(age >= 0 && age < KEPT_KEYRING_MS)) return null
      const state = await session.approvalOf(kept.keyring).catch(() => null)
      if (state?.state === 'approved') return state.keyring
      if (lastRead === kept) lastRead = undefined
      return null
    },

    /**
     * {@link approval} for a stored keyring the caller already read from Adea, as the keyring
     * route answers it (`keyring`): the machine picker reads it in one batch with the machines.
     * It is verified exactly as {@link approval} verifies the one it reads itself.
     */
    async approvalOf(keyring: unknown): Promise<RelaySessionApprovalState> {
      const current = await record()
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
     * Pins the workspace key (its genesis device's) of this keyring. Call it only after the person
     * confirmed that the fingerprint shown here matches the workspace code the approving device
     * shows.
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
     * This session's signing key, for the requests it signs outside the relay, such as device
     * sync. The private key is a non-extractable `CryptoKey`; it never leaves the browser.
     */
    async signingKey(): Promise<RelaySessionKey> {
      return (await record()).key
    },

    /**
     * The workspace content key versions a manager device wrapped to this session, newest first.
     * A wrap no manager of the verified keyring signed (before one is read, the pinned genesis
     * device), or one for another session, is skipped.
     */
    async contentKeys(): Promise<readonly SyncContentKey[]> {
      const current = await record()
      if (!current.primary) throw new RelaySessionError('RELAY_SESSION_NOT_APPROVED')
      const pinned = current.primary
      const keyring = await storedKeyring(true)
        .then((stored) => (stored ? trusted(current, stored) : undefined))
        .catch(() => undefined)
      const signers = keyring ? contentKeyWrapSigners(keyring, pinned) : [pinned]
      const { wraps } = await options.request<{ wraps: readonly unknown[] }>(
        `${base}/content-keys/${encodeURIComponent(current.key.keyId)}`,
        URGENT_READ
      )
      // One key per version, a current manager's wrap over a former's, each with the revision by
      // which it existed (`unwrapSyncContentKeys`).
      const { keys } = await unwrapSyncContentKeys(Array.isArray(wraps) ? wraps : [], {
        signers,
        workspaceId: current.primary.workspaceId,
        recipientKeyId: current.key.keyId,
        encryptionPrivateKey: current.encryption.privateKey,
      })
      return keys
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
        async keep(context) {
          const iv = crypto.getRandomValues(new Uint8Array(12))
          const ciphertext = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(envelope.commandId) },
            await keptKey(current),
            new TextEncoder().encode(JSON.stringify({ key: returnKey.privateKey, context }))
          )
          return {
            envelope,
            wrapped: {
              iv: encodeBase64Url(iv),
              ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
            },
          }
        },
      }
    },

    /**
     * Opens the machine's answer to a kept command, after a reload too: the return key unwraps only
     * under this session's key and command id, and the answer must come from the target machine in
     * the newest keyring this session trusts. `RELAY_KEYRING_UNAVAILABLE` when that keyring could
     * not be read, which says nothing about the answer; a refusal to read it is thrown as it came.
     */
    async openKept(kept: RelayKeptCommand, result: unknown): Promise<RelayKeptAnswer> {
      const current = await record()
      if (!current.primary) throw new RelaySessionError('RELAY_SESSION_NOT_APPROVED')
      const stored = await storedKeyring().catch((error: unknown) => {
        const status = isRecord(error) && typeof error.status === 'number' ? error.status : 0
        // Asked again, a refusal stays one, and each time costs the server a read. Signed out or
        // too soon is not one.
        if (status >= 400 && status < 500 && status !== 401 && status !== 429) throw error
        throw new RelaySessionError('RELAY_KEYRING_UNAVAILABLE')
      })
      const keyring = await trusted(current, stored)
      const unwrapped = JSON.parse(
        new TextDecoder().decode(
          await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: new Uint8Array(decodeBase64Url(kept.wrapped.iv)),
              additionalData: new TextEncoder().encode(kept.envelope.commandId),
            },
            await keptKey(current),
            new Uint8Array(decodeBase64Url(kept.wrapped.ciphertext))
          )
        )
      ) as { key: string; context: Record<string, unknown> }
      const opened = await openAuthenticatedRelayResult({
        envelope: result,
        command: kept.envelope,
        keyring,
        returnPrivateKey: unwrapped.key,
        now: now(),
      })
      return {
        plaintext: opened.plaintext,
        answeredAt: opened.header.issuedAt,
        context: unwrapped.context,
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
        const transaction = database.transaction('sessions', mode)
        const request = use(transaction.objectStore('sessions'))
        // A write is kept once its transaction completes: a full disk refuses it after the request
        // succeeded.
        transaction.addEventListener('complete', () => resolve(request.result as T))
        transaction.addEventListener('abort', () => reject(transaction.error ?? request.error))
      })
    } finally {
      database.close()
    }
  }
  const load = async () =>
    openStoredRelaySession(
      workspaceId,
      await run<unknown>('readonly', (store) => store.get(workspaceId))
    )
  return {
    load,
    create: async (record) => {
      const stored = await sealStoredRelaySession(workspaceId, record)
      try {
        await run('readwrite', (store) => store.add(stored, workspaceId))
        return record
      } catch (error) {
        if ((error as DOMException | null)?.name !== 'ConstraintError') throw error
      }
      const kept = await load()
      if (kept) return kept
      // What is there cannot be opened, so it is of no use to any tab.
      await run('readwrite', (store) => store.put(stored, workspaceId))
      return record
    },
    save: async (record) => {
      const stored = await sealStoredRelaySession(workspaceId, record)
      await run('readwrite', (store) => store.put(stored, workspaceId))
    },
  }
}

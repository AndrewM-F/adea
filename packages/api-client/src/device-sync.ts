import type { ContentKey, ContentSeal } from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  sha256,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  assertSyncLogAdvances,
  DeviceSyncError,
  foldSyncItems,
  generateSyncDataKey,
  MAX_SYNC_BATCH,
  MAX_SYNC_LOG_PAGE,
  newSyncEntryId,
  newSyncObjectId,
  nextSyncHlc,
  observeSyncHlc,
  openSyncBlob,
  openSyncDataKey,
  openSyncEntry,
  sealSyncBlob,
  sealSyncDataKey,
  sealSyncEntry,
  signSyncRequest,
  SyncAppendResponseSchema,
  SyncCommitResponseSchema,
  SyncDownloadResponseSchema,
  SyncLogPageSchema,
  SyncReleaseResponseSchema,
  SyncUploadResponseSchema,
  SyncUsageSchema,
  SYNC_REQUEST_HEADER,
  type SyncEntry,
  type SyncHlc,
  type SyncItemState,
  type SyncNamespace,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

/** One log entry this device verified and opened, with the key that signed it. */
export type OpenedSyncEntry = Awaited<ReturnType<typeof openSyncEntry>>

export type DeviceSyncAction =
  | 'uploads'
  | 'commits'
  | 'downloads'
  | 'releases'
  | 'append'
  | 'log'
  | 'usage'

/**
 * Why Adea or the object store refused a sync call. `code` is the server's (`SYNC_*`,
 * `SYNC_KEYRING_UNAVAILABLE`, `SYNC_AUTHOR_MISMATCH`), or `SYNC_UNAVAILABLE` when it gave none.
 * Data that fails to verify or open throws the protocol's `DeviceSyncError` instead.
 */
export class DeviceSyncRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code)
    this.name = 'DeviceSyncRequestError'
  }
}

/** An entry the log served that this device refused to apply, and why. */
export type RejectedSyncEntry = Readonly<{
  seq: number
  entryId: string
  code: string
}>

export type DeviceSyncPull = Readonly<{
  /** Verified and opened entries in log order. */
  entries: readonly OpenedSyncEntry[]
  /** Entries that failed to verify or open; they are skipped, never applied. A missing
   * content key is not a rejection: the pull stops there (`waitingForKey`). */
  rejected: readonly RejectedSyncEntry[]
  /** The highest `seq` read; pass it to the next pull and keep it as the rollback floor. */
  cursor: number
  /** True when the pull stopped at an entry sealed under a content key this device lacks. */
  waitingForKey: boolean
}>

export type DeviceSyncPutResult = Readonly<{
  entryId: string
  seq: number
  objectId: string
  hlc: SyncHlc
}>

/** What `getObject` needs from a put entry or a folded item version. */
export type DeviceSyncObjectRef = Readonly<{
  objectId: string
  dataKey: ContentSeal
  /** When given, the opened bytes must hash to it. */
  plaintextSha256?: string
}>

export type DeviceSyncOptions = Readonly<{
  /** Adea's API fetch. Presigned object URLs are fetched with it too, without `authHeaders`. */
  fetch?: typeof fetch
  /** Adea's API base; the default `/api` is the web app's own origin. */
  baseUrl?: string
  /** The sign-in headers for Adea API calls; never sent to the object store. */
  authHeaders?: () => HeadersInit | Promise<HeadersInit>
  /** The Adea workspace (UUID), which names the route. */
  workspaceId: string
  /** The Control Plane workspace (`wsp_…`), which every seal, signature and keyring binds to. */
  controlPlaneWorkspaceId: string
  /** This device's or session's relay signing key, an entry of the workspace keyring. */
  signingKey: () => RelaySigningKeyPair | Promise<RelaySigningKeyPair>
  /** The workspace keyring, already verified against the pinned primary device. */
  keyring: () => AuthorizedSenderKeyring | Promise<AuthorizedSenderKeyring>
  /** The content key versions wrapped to this device or session, newest first. */
  contentKeys: () => Promise<readonly ContentKey[]>
  now?: () => Date
  /** The last clock reading this device persisted, so writes order after everything it saw. */
  hlc?: SyncHlc
}>

/**
 * This device's or session's end of encrypted device sync (adea-ai/adea#1865). Objects are sealed
 * under a fresh data key before they leave the device and go straight to the object store; the
 * data key travels sealed under the workspace content key inside a signed log entry. Adea and the
 * Control Plane see opaque ids, padded sizes and author key ids, never a path or a byte of content.
 */
export function createDeviceSync(options: DeviceSyncOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const now = options.now ?? (() => new Date())
  const base = (options.baseUrl ?? '/api').replace(/\/$/, '')
  const route = `${base}/v1/workspaces/${encodeURIComponent(options.workspaceId)}/sync`
  const binding = (objectId: string) => ({
    workspaceId: options.controlPlaneWorkspaceId,
    objectId,
  })
  let hlc = options.hlc

  let keys: Promise<readonly ContentKey[]> | undefined
  const load = (refresh = false) => {
    if (!keys || refresh)
      keys = options.contentKeys().catch((error: unknown) => {
        keys = undefined
        throw error
      })
    return keys
  }
  async function contentKey(ckv?: number): Promise<ContentKey | undefined> {
    const find = (list: readonly ContentKey[]) =>
      ckv === undefined ? list[0] : list.find((candidate) => candidate.ckv === ckv)
    // A version newer than the ones held arrives with the next read of the wraps.
    return find(await load()) ?? find(await load(true))
  }
  /** Writes re-read the keys first, so a write after a rotation seals under the new version. */
  async function newestKey(): Promise<ContentKey> {
    const key = (await load(true))[0]
    if (!key) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
    return key
  }

  async function call<T>(
    action: DeviceSyncAction,
    body: unknown,
    schema: { parse: (value: unknown) => T }
  ): Promise<T> {
    const url = `${route}/${action}`
    const bytes = new TextEncoder().encode(JSON.stringify(body))
    const signature = await signSyncRequest({
      key: await options.signingKey(),
      method: 'POST',
      // The worker checks the signature over the pathname it receives.
      path: /^https?:\/\//i.test(url) ? new URL(url).pathname : url,
      body: bytes,
      now: now(),
    })
    const headers = new Headers(await options.authHeaders?.())
    headers.set('content-type', 'application/json')
    headers.set(SYNC_REQUEST_HEADER, signature)
    const response = await doFetch(url, {
      method: 'POST',
      headers,
      body: bytes,
    })
    const answer: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new DeviceSyncRequestError(errorCode(answer), response.status)
    try {
      return schema.parse(answer)
    } catch {
      throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', response.status)
    }
  }

  async function storage(url: string, init: RequestInit): Promise<Response> {
    // A presigned URL carries its own authorization; no Adea credential goes to the store.
    const response = await doFetch(url, { ...init, credentials: 'omit' })
    if (!response.ok) throw new DeviceSyncRequestError('SYNC_STORAGE_FAILED', response.status)
    return response
  }

  async function append(entry: SyncEntry): Promise<number> {
    const signed = await sealSyncEntry({
      contentKey: await newestKey(),
      workspaceId: options.controlPlaneWorkspaceId,
      entry,
      author: await options.signingKey(),
    })
    const answer = await call('append', { entries: [signed] }, SyncAppendResponseSchema)
    const stored = answer.entries.find((candidate) => candidate.entryId === entry.entryId)
    if (!stored) throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
    return stored.seq
  }

  async function tick(): Promise<SyncHlc> {
    hlc = nextSyncHlc(hlc, now().getTime(), (await options.signingKey()).keyId)
    return hlc
  }

  return {
    /** The newest clock reading; persist it with the cursor. */
    clock: (): SyncHlc | undefined => hlc,

    /**
     * Seals `bytes` under a new data key, uploads the ciphertext straight to the object store,
     * and appends a signed `put` entry naming it. `parents` are the item heads this replaces.
     */
    async putObject(
      namespace: SyncNamespace,
      itemId: string,
      bytes: Uint8Array,
      put: Readonly<{
        path: string
        parents?: readonly string[]
        contentType?: string
        mtimeMs?: number
      }>
    ): Promise<DeviceSyncPutResult> {
      const objectId = newSyncObjectId()
      const dataKey = generateSyncDataKey()
      try {
        const sealed = await sealSyncBlob(dataKey, binding(objectId), bytes)
        const upload = await call(
          'uploads',
          {
            objectId,
            size: sealed.byteLength,
            ciphertextSha256: await sha256(sealed),
          },
          SyncUploadResponseSchema
        )
        if (upload.objectId !== objectId)
          throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
        // The presigned PUT is bound to exactly these headers (length and checksum).
        await storage(upload.url, {
          method: 'PUT',
          headers: upload.headers,
          // sealSyncBlob allocates a fresh ArrayBuffer for the blob.
          body: sealed as Uint8Array<ArrayBuffer>,
        })
        const committed = await call('commits', { objectId }, SyncCommitResponseSchema)
        if (committed.objectId !== objectId || committed.size !== sealed.byteLength)
          throw new DeviceSyncRequestError('SYNC_RESPONSE_INVALID', 200)
        const key = await newestKey()
        const clock = await tick()
        const entryId = newSyncEntryId()
        const seq = await append({
          entryVersion: 1,
          entryId,
          kind: 'put',
          namespace,
          itemId,
          hlc: clock,
          path: put.path,
          objectId,
          dataKey: await sealSyncDataKey(key, binding(objectId), dataKey),
          plaintextSha256: await sha256(bytes),
          size: bytes.byteLength,
          ...(put.contentType === undefined ? {} : { contentType: put.contentType }),
          ...(put.mtimeMs === undefined ? {} : { mtimeMs: put.mtimeMs }),
          parents: [...(put.parents ?? [])],
        })
        return { entryId, seq, objectId, hlc: clock }
      } finally {
        dataKey.fill(0)
      }
    },

    /** Appends a signed `delete` entry replacing the item's current heads. */
    async deleteItem(
      namespace: SyncNamespace,
      itemId: string,
      remove: Readonly<{ parents: readonly string[] }>
    ): Promise<Readonly<{ entryId: string; seq: number; hlc: SyncHlc }>> {
      const clock = await tick()
      const entryId = newSyncEntryId()
      const seq = await append({
        entryVersion: 1,
        entryId,
        kind: 'delete',
        namespace,
        itemId,
        hlc: clock,
        parents: [...remove.parents],
      })
      return { entryId, seq, hlc: clock }
    },

    /**
     * Reads the log after `afterSeq` up to its head, verifying each entry against the keyring and
     * opening it with the content key version it names. A head below `afterSeq` is a rollback and
     * throws. Clocks seen are folded into this device's clock.
     */
    async pull(afterSeq: number, limit = MAX_SYNC_LOG_PAGE): Promise<DeviceSyncPull> {
      const keyring = await options.keyring()
      const entries: OpenedSyncEntry[] = []
      const rejected: RejectedSyncEntry[] = []
      let cursor = afterSeq
      for (;;) {
        const page = await call('log', { afterSeq: cursor, limit }, SyncLogPageSchema)
        if (page.headSeq < afterSeq) throw new DeviceSyncError('SYNC_LOG_ROLLED_BACK')
        assertSyncLogAdvances(cursor, page.entries)
        for (const stored of page.entries) {
          try {
            const opened = await openSyncEntry({
              workspaceId: options.controlPlaneWorkspaceId,
              keyring,
              entry: stored,
              contentKey,
            })
            hlc = observeSyncHlc(hlc, opened.hlc)
            entries.push(opened)
          } catch (error) {
            if (!(error instanceof DeviceSyncError)) throw error
            // This device has not received that content key yet: stop before the entry, so the
            // next pull retries it once the primary device shares the key, instead of skipping it.
            if (error.code === 'SYNC_KEY_UNAVAILABLE')
              return { entries, rejected, cursor, waitingForKey: true }
            rejected.push({
              seq: stored.seq,
              entryId: stored.entryId,
              code: error.code,
            })
          }
          cursor = stored.seq
        }
        if (cursor >= page.headSeq || page.entries.length === 0) break
      }
      return { entries, rejected, cursor, waitingForKey: false }
    },

    /** Item states from opened entries: the winning version, conflicts and missing parents. */
    fold: (entries: Iterable<OpenedSyncEntry>): Map<string, SyncItemState> =>
      foldSyncItems(entries),

    /** Downloads one object straight from the store and opens it with its sealed data key. */
    async getObject(ref: DeviceSyncObjectRef): Promise<Uint8Array> {
      const answer = await call(
        'downloads',
        { objectIds: [ref.objectId] },
        SyncDownloadResponseSchema
      )
      const download = answer.downloads.find((candidate) => candidate.objectId === ref.objectId)
      if (!download) throw new DeviceSyncRequestError('SYNC_OBJECT_NOT_COMMITTED', 404)
      const key = await contentKey(ref.dataKey.ckv)
      if (!key) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
      const dataKey = await openSyncDataKey(key, binding(ref.objectId), ref.dataKey)
      try {
        const response = await storage(download.url, { method: 'GET' })
        const sealed = new Uint8Array(await response.arrayBuffer())
        if (sealed.byteLength !== download.size) throw new DeviceSyncError('SYNC_BLOB_INVALID')
        const plaintext = await openSyncBlob(dataKey, binding(ref.objectId), sealed)
        if (ref.plaintextSha256 !== undefined && (await sha256(plaintext)) !== ref.plaintextSha256)
          throw new DeviceSyncError('SYNC_BLOB_INVALID')
        return plaintext
      } finally {
        dataKey.fill(0)
      }
    },

    /** The newest content key version this device or session holds, re-read from its keys. */
    async contentKeyVersion(): Promise<number | undefined> {
      return (await load(true))[0]?.ckv
    },

    /**
     * Seals an object's data key again under the newest content key version and appends a signed
     * `rewrap` entry for it, so the object opens without the version it was first sealed under.
     * The object itself is not uploaded again. The primary device does this after a rotation.
     */
    async rewrap(
      namespace: SyncNamespace,
      itemId: string,
      ref: Pick<DeviceSyncObjectRef, 'objectId' | 'dataKey'>
    ): Promise<Readonly<{ entryId: string; seq: number; hlc: SyncHlc; dataKey: ContentSeal }>> {
      const sealedUnder = await contentKey(ref.dataKey.ckv)
      if (!sealedUnder) throw new DeviceSyncError('SYNC_KEY_UNAVAILABLE')
      const key = await newestKey()
      const dataKey = await openSyncDataKey(sealedUnder, binding(ref.objectId), ref.dataKey)
      try {
        const resealed = await sealSyncDataKey(key, binding(ref.objectId), dataKey)
        const clock = await tick()
        const entryId = newSyncEntryId()
        const seq = await append({
          entryVersion: 1,
          entryId,
          kind: 'rewrap',
          namespace,
          itemId,
          hlc: clock,
          objectId: ref.objectId,
          dataKey: resealed,
        })
        return { entryId, seq, hlc: clock, dataKey: resealed }
      } finally {
        dataKey.fill(0)
      }
    },

    /** Tells the server these objects are no longer referenced, in batches. */
    async release(objectIds: readonly string[]): Promise<number> {
      let released = 0
      for (let start = 0; start < objectIds.length; start += MAX_SYNC_BATCH) {
        const batch = objectIds.slice(start, start + MAX_SYNC_BATCH)
        released += (await call('releases', { objectIds: batch }, SyncReleaseResponseSchema))
          .released
      }
      return released
    },

    /** Ciphertext bytes stored for the workspace and its quota. */
    usage: () => call('usage', {}, SyncUsageSchema),
  }
}

function errorCode(answer: unknown): string {
  return answer !== null &&
    typeof answer === 'object' &&
    typeof (answer as { code?: unknown }).code === 'string'
    ? (answer as { code: string }).code
    : 'SYNC_UNAVAILABLE'
}

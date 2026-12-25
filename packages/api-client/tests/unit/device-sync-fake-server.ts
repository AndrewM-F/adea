// The in-memory Adea sync route and object store the device-sync client tests run against.
import {
  sha256,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  encodeSyncSnapshot,
  newSyncEntryId,
  SYNC_LOG_GENERATION,
  SYNC_REQUEST_HEADER,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { createDeviceSync } from '../../src/device-sync'
import { syncSnapshotItems } from '../../src/synced-library'

export const adeaWorkspaceId = '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f'
export const workspaceId = 'wsp_sync-client-1'
export const issuedAt = '2026-10-31T00:00:00.000Z'
export const canaryPath = 'Synced/device-sync-canary-7c21.txt'
export const canaryBody = new TextEncoder().encode('device-sync-canary-body-7c21')
export const route = `/api/v1/workspaces/${adeaWorkspaceId}/sync/`

export const json = (body: unknown, status = 200) => Response.json(body, { status })

export type Stored = Record<string, unknown> & {
  seq: number
  entryId: string
  ciphertext: string
}
export type SyncBody = {
  objectId: string
  objectIds: string[]
  size: number
  ciphertextSha256: string
  entries: Stored[]
  afterSeq: number
  limit?: number
  entryId: string
  throughSeq: number
  prevEntryId: string | null
  partObjectIds?: string[]
  appliedSeq: number
}

/** A checkpoint as the fake Control Plane registered it. */
export type Registered = Stored & {
  throughSeq: number
  prevEntryId: string | null
  partObjectIds: string[]
  registeredAt: string
}

/** An in-memory Adea sync route and object store that check what a real one checks. */
export function fakeServer(keyring: AuthorizedSenderKeyring, now: () => Date) {
  const objects = new Map<
    string,
    { size: number; checksum: string; bytes?: Uint8Array<ArrayBuffer> }
  >()
  const log: Stored[] = []
  const requests: { url: string; headers: Headers }[] = []
  let failNext: { status: number; code: string } | undefined
  // A server that answers log pages its own way (withholding entries, ending early).
  let servePage:
    | ((page: { entries: Stored[]; headSeq: number }, afterSeq: number) => unknown)
    | undefined
  // Log compaction (sync-compaction design 2.3): rows at or below `floor` are pruned.
  let floor = 0
  // The seq before the log's first: above 0 once the copy was deleted.
  let start = 0
  const head = () => start + log.length
  const checkpoints: Registered[] = []
  const acks: { readerKeyId: string; appliedSeq: number }[] = []
  // How a server from before compaction answers its routes: an old worker (404) or an old
  // Control Plane behind a new worker (503 CONTROL_PLANE_UNAVAILABLE).
  let compaction: 'on' | 404 | 503 = 'on'
  // Answers the next `log/checkpoint` read through this, once (a tampered or stale answer).
  let serveCheckpoint: ((answer: Record<string, unknown>) => unknown) | undefined
  /** Deletes everything stored; the log goes on in the next generation of seqs. */
  function erase() {
    const releasedObjects = objects.size
    if (releasedObjects === 0 && log.length === 0) return 0
    start = floor = (Math.floor(head() / SYNC_LOG_GENERATION) + 1) * SYNC_LOG_GENERATION
    objects.clear()
    log.length = 0
    checkpoints.length = 0
    return releasedObjects
  }
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://octy.ink')
    const headers = new Headers(init.headers)
    requests.push({ url: url.toString(), headers })
    if (url.hostname === 'r2.example') {
      const objectId = url.pathname.split('/').at(-1) ?? ''
      const object = objects.get(objectId)
      if (!object) return new Response(null, { status: 404 })
      if (init.method === 'PUT') {
        const bytes = new Uint8Array(init.body as Uint8Array)
        if (
          headers.get('content-length') !== String(object.size) ||
          headers.get('x-amz-checksum-sha256') !== object.checksum ||
          bytes.byteLength !== object.size
        )
          return new Response(null, { status: 403 })
        object.bytes = bytes
        return new Response(null, { status: 200 })
      }
      return object.bytes ? new Response(object.bytes) : new Response(null, { status: 404 })
    }
    if (!url.pathname.startsWith(route)) return json({ code: 'NOT_FOUND' }, 404)
    const body = new Uint8Array(init.body as Uint8Array)
    let author
    try {
      author = await verifySyncRequest({
        header: headers.get(SYNC_REQUEST_HEADER),
        method: init.method ?? 'GET',
        path: url.pathname,
        body,
        keyring,
        workspaceId,
        now: now(),
      })
    } catch (error) {
      return json(
        {
          code: error instanceof DeviceSyncError ? error.code : 'SYNC_UNAVAILABLE',
        },
        401
      )
    }
    if (failNext) {
      const failure = failNext
      failNext = undefined
      return json({ code: failure.code }, failure.status)
    }
    const request = JSON.parse(new TextDecoder().decode(body)) as SyncBody
    const action = url.pathname.slice(route.length)
    if (compaction !== 'on' && ['checkpoint', 'register', 'ack'].includes(action))
      return compaction === 404
        ? json({ code: 'NOT_FOUND' }, 404)
        : json({ code: 'CONTROL_PLANE_UNAVAILABLE' }, 503)
    switch (action) {
      case 'uploads': {
        const { objectId, size, ciphertextSha256 } = request
        const checksum = Buffer.from(ciphertextSha256.slice(7), 'hex').toString('base64')
        objects.set(objectId, { size, checksum })
        return json({
          objectId,
          url: `https://r2.example/sync/v1/${workspaceId}/${objectId}`,
          headers: {
            'content-length': String(size),
            'x-amz-checksum-sha256': checksum,
          },
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'commits': {
        const { objectId } = request
        const object = objects.get(objectId)
        if (!object?.bytes) return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        return json({ objectId, size: object.size })
      }
      case 'downloads': {
        const { objectIds } = request
        const found = objectIds.filter((id) => objects.get(id)?.bytes)
        return json({
          downloads: found.map((objectId) => ({
            objectId,
            url: `https://r2.example/sync/v1/${workspaceId}/${objectId}`,
            size: objects.get(objectId)!.size,
          })),
          missing: objectIds.filter((id) => !found.includes(id)),
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'releases':
        return json({ released: request.objectIds.length })
      case 'append': {
        const { entries } = request
        if (entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
          return json({ code: 'SYNC_AUTHOR_MISMATCH' }, 403)
        const answered = entries.map((entry) => {
          const seq = head() + 1
          log.push({ ...entry, seq, createdAt: now().toISOString() })
          return { entryId: entry.entryId, seq }
        })
        return json({ entries: answered })
      }
      case 'log': {
        const { afterSeq, limit = 500 } = request
        // Never a partial page: a read below the floor is refused whole.
        if (afterSeq < floor) return json({ code: 'SYNC_LOG_COMPACTED' }, 409)
        const page = {
          entries: log.filter((entry) => entry.seq > afterSeq).slice(0, limit),
          headSeq: head(),
        }
        return json(servePage ? servePage(page, afterSeq) : page)
      }
      case 'checkpoint': {
        const answer = {
          checkpoint: checkpoints.at(-1) ?? null,
          previous: checkpoints.at(-2) ?? null,
          floorSeq: floor,
          headSeq: head(),
        }
        const serve = serveCheckpoint
        serveCheckpoint = undefined
        return json(serve ? serve(answer) : answer)
      }
      case 'register': {
        const { entryId, throughSeq, prevEntryId, partObjectIds = [] } = request
        const row = log.find((entry) => entry.entryId === entryId)
        if (!row || row.authorKeyId !== author.senderKeyId || throughSeq >= row.seq)
          return json({ code: 'SYNC_CHECKPOINT_INVALID' }, 409)
        const latest = checkpoints.at(-1)
        const answer = { entryId, seq: row.seq, throughSeq, prevEntryId }
        if (latest?.entryId === entryId && latest.throughSeq === throughSeq) return json(answer)
        if ((latest?.entryId ?? null) !== prevEntryId || throughSeq <= (latest?.throughSeq ?? -1))
          return json({ code: 'SYNC_CHECKPOINT_CONFLICT' }, 409)
        checkpoints.push({
          ...row,
          throughSeq,
          prevEntryId,
          partObjectIds,
          registeredAt: now().toISOString(),
        })
        return json(answer)
      }
      case 'ack': {
        if (request.appliedSeq > head()) return json({ code: 'SYNC_REQUEST_INVALID' }, 400)
        acks.push({ readerKeyId: author.senderKeyId, appliedSeq: request.appliedSeq })
        return json({ appliedSeq: request.appliedSeq })
      }
      case 'erase':
        return json({ releasedObjects: erase(), headSeq: head() })
      case 'usage':
        return json({
          usedBytes: [...objects.values()].reduce((sum, object) => sum + object.size, 0),
          quotaBytes: 1_000_000,
        })
      default:
        return json({ code: 'NOT_FOUND' }, 404)
    }
  }
  return {
    fetch: fetch as typeof globalThis.fetch,
    objects,
    log,
    requests,
    fail(status: number, code: string) {
      failNext = { status, code }
    },
    /** Answers every log page through `serve` from now on. */
    servePages(serve: typeof servePage) {
      servePage = serve
    },
    erase,
    checkpoints,
    acks,
    /** Prunes every row at or below `through`, as the Control Plane's prune job would. */
    prune(through: number) {
      floor = Math.max(floor, through)
    },
    floor: () => floor,
    /** Answers the compaction routes as a server from before them would. */
    compactionRoutes(mode: typeof compaction) {
      compaction = mode
    },
    /** Answers the next `log/checkpoint` read through `serve`. */
    serveCheckpointOnce(serve: typeof serveCheckpoint) {
      serveCheckpoint = serve
    },
  }
}

/** The client calls a checkpoint writer needs (the primary's). */
type CheckpointClient = Pick<
  ReturnType<typeof createDeviceSync>,
  | 'pull'
  | 'resealDataKey'
  | 'syncAuthorities'
  | 'uploadSnapshot'
  | 'sealCheckpoint'
  | 'appendSealed'
  | 'registerCheckpoint'
>

/**
 * Writes and registers a checkpoint through the log's head as the primary would (design 2.7):
 * every head with its seq, data keys sealed again under the newest version, the snapshot sealed
 * and uploaded, the entry appended and registered. Answers the entry id and what it covers.
 */
export async function writeCheckpoint(
  client: CheckpointClient,
  input: Readonly<{
    primarySigningKeyId: string
    prev: Readonly<{ entryId: string; throughSeq: number }> | null
    /** Override the throughSeq the entry claims (to forge a mismatch). */
    claim?: number
    register?: boolean
  }>
): Promise<Readonly<{ entryId: string; throughSeq: number; seq: number }>> {
  const pulled = await client.pull(input.prev?.throughSeq ?? 0)
  const seqOf = new Map(pulled.sealed.map((entry) => [entry.entryId, entry.seq]))
  const opened = [
    ...(pulled.base?.heads ?? []).map((head) => ({
      ...head,
      seq: pulled.base!.headSeqs[head.entryId]!,
    })),
    ...pulled.entries.map((entry) => ({ ...entry, seq: seqOf.get(entry.entryId)! })),
  ]
  const throughSeq = input.claim ?? pulled.cursor
  const entryId = newSyncEntryId()
  const items = await syncSnapshotItems(opened, {
    ...(await client.syncAuthorities()),
    tombstonesSinceMs: 0,
    reseal: (objectId, dataKey) => client.resealDataKey(objectId, dataKey),
  })
  const bytes = encodeSyncSnapshot({
    format: 'adea.sync-snapshot',
    version: 1,
    workspaceId,
    checkpointEntryId: entryId,
    throughSeq,
    prev: input.prev,
    items,
  })
  const parts = await client.uploadSnapshot(bytes)
  const sealed = await client.sealCheckpoint({
    entryId,
    itemId: CHECKPOINT_ITEM,
    throughSeq,
    prev: input.prev,
    snapshot: { plaintextSha256: await sha256(bytes), size: bytes.byteLength, parts },
    itemCount: items.length,
    headCount: items.reduce((sum, item) => sum + item.heads.length, 0),
    tombstonesSince: new Date(0).toISOString(),
  })
  const seq = await client.appendSealed(sealed)
  if (input.register !== false)
    await client.registerCheckpoint({
      entryId,
      throughSeq: pulled.cursor,
      prevEntryId: input.prev?.entryId ?? null,
    })
  return { entryId, throughSeq: pulled.cursor, seq }
}

const CHECKPOINT_ITEM = `sit_${'c'.repeat(32)}`

// The in-memory Adea sync route and object store the device-sync client tests run against.
import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  SYNC_REQUEST_HEADER,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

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
    switch (url.pathname.slice(route.length)) {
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
          const seq = log.length + 1
          log.push({ ...entry, seq, createdAt: now().toISOString() })
          return { entryId: entry.entryId, seq }
        })
        return json({ entries: answered })
      }
      case 'log': {
        const { afterSeq, limit = 500 } = request
        const page = {
          entries: log.filter((entry) => entry.seq > afterSeq).slice(0, limit),
          headSeq: log.length,
        }
        return json(servePage ? servePage(page, afterSeq) : page)
      }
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
  }
}

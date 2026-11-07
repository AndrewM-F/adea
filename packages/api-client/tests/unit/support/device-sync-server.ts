// An in-memory Adea sync route, Control Plane and object store with the Control Plane's own rules
// (control-plane packages/database/src/device-sync-repository.ts, device-sync.service.ts):
// - uploads: a new object reserves quota; the same id, size and checksum again re-presigns while it
//   is pending; a committed or released object answers 409 SYNC_OBJECT_CONFLICT.
// - commits: checks the stored bytes; a released or never-stored object answers 409.
// - append: an entry id already in the log with the same bytes converges on its seq, different
//   bytes answer 409 SYNC_ENTRY_CONFLICT; every named object must be committed.
// Faults can drop a request before it arrives or lose the answer after it was applied.
import {
  generateContentKey,
  importContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  generateRelaySigningKeyPair,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  SYNC_REQUEST_HEADER,
  verifySyncRequest,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync, type DeviceSyncOutboxStore } from '../../../src/device-sync'

export const adeaWorkspaceId = '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f'
export const workspaceId = 'wsp_sync-outbox-1'
const issuedAt = '2026-10-31T00:00:00.000Z'
const route = `/api/v1/workspaces/${adeaWorkspaceId}/sync/`

type Stored = Record<string, unknown> & {
  seq: number
  entryId: string
  ciphertext: string
  nonce: string
  signature: string
  objectIds: string[]
}
type ObjectRow = {
  size: number
  checksum: string
  state: 'pending' | 'committed' | 'released'
  bytes?: Uint8Array<ArrayBuffer>
}
export type Fault = Readonly<{
  action: string
  /** `drop`: the request never arrives. `lose`: it is applied and the answer is lost. */
  mode: 'drop' | 'lose' | 'status'
  status?: number
  code?: string
}>

const json = (body: unknown, status = 200) => Response.json(body, { status })

export function syncServer(keyring: () => AuthorizedSenderKeyring, now: () => Date) {
  const objects = new Map<string, ObjectRow>()
  const log: Stored[] = []
  const requests: { url: string; body: string }[] = []
  const faults: Fault[] = []
  let offline = false
  const handle = async (url: URL, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers)
    if (url.hostname === 'r2.example') {
      const objectId = url.pathname.split('/').at(-1) ?? ''
      const object = objects.get(objectId)
      if (!object || object.state === 'released') return new Response(null, { status: 404 })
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
        keyring: keyring(),
        workspaceId,
        now: now(),
      })
    } catch (error) {
      const code = error instanceof DeviceSyncError ? error.code : 'SYNC_UNAVAILABLE'
      return json({ code }, code === 'SYNC_AUTHOR_REVOKED' ? 403 : 401)
    }
    const request = JSON.parse(new TextDecoder().decode(body))
    switch (url.pathname.slice(route.length)) {
      case 'uploads': {
        const { objectId, size, ciphertextSha256 } = request
        const checksum = Buffer.from(ciphertextSha256.slice(7), 'hex').toString('base64')
        const existing = objects.get(objectId)
        if (existing) {
          if (existing.size !== size || existing.checksum !== checksum)
            return json({ code: 'SYNC_OBJECT_CONFLICT' }, 409)
          if (existing.state !== 'pending') return json({ code: 'SYNC_OBJECT_CONFLICT' }, 409)
        } else objects.set(objectId, { size, checksum, state: 'pending' })
        return json({
          objectId,
          url: `https://r2.example/sync/v1/${workspaceId}/${objectId}`,
          headers: { 'content-length': String(size), 'x-amz-checksum-sha256': checksum },
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'commits': {
        const object = objects.get(request.objectId)
        if (!object || object.state === 'released' || !object.bytes)
          return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        object.state = 'committed'
        return json({ objectId: request.objectId, size: object.size })
      }
      case 'downloads': {
        const ids: string[] = request.objectIds
        const found = ids.filter((id) => objects.get(id)?.state === 'committed')
        return json({
          downloads: found.map((objectId) => ({
            objectId,
            url: `https://r2.example/sync/v1/${workspaceId}/${objectId}`,
            size: objects.get(objectId)!.size,
          })),
          missing: ids.filter((id) => !found.includes(id)),
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'releases':
        for (const id of request.objectIds as string[]) {
          const object = objects.get(id)
          if (object) object.state = 'released'
        }
        return json({ released: request.objectIds.length })
      case 'append': {
        const entries: Stored[] = request.entries
        if (entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
          return json({ code: 'SYNC_AUTHOR_MISMATCH' }, 403)
        const fresh: Stored[] = []
        for (const entry of entries) {
          const known = log.find((row) => row.entryId === entry.entryId)
          if (!known) fresh.push(entry)
          else if (
            known.ciphertext !== entry.ciphertext ||
            known.nonce !== entry.nonce ||
            known.signature !== entry.signature
          )
            return json({ code: 'SYNC_ENTRY_CONFLICT' }, 409)
        }
        if (
          fresh.some((entry) =>
            entry.objectIds.some((id) => objects.get(id)?.state !== 'committed')
          )
        )
          return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        for (const entry of fresh)
          log.push({ ...entry, seq: log.length + 1, createdAt: now().toISOString() })
        return json({
          entries: entries.map((entry) => ({
            entryId: entry.entryId,
            seq: log.find((row) => row.entryId === entry.entryId)!.seq,
          })),
        })
      }
      case 'log': {
        const { afterSeq, limit = 500 } = request
        return json({
          entries: log.filter((entry) => entry.seq > afterSeq).slice(0, limit),
          headSeq: log.length,
        })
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
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://octy.ink')
    const action =
      url.hostname === 'r2.example' ? `r2:${init.method}` : url.pathname.split('/').at(-1)!
    requests.push({
      url: url.toString(),
      body: init.body ? Buffer.from(init.body as Uint8Array).toString('latin1') : '',
    })
    if (offline) throw new TypeError('fetch failed')
    const index = faults.findIndex((fault) => fault.action === action)
    const fault = index >= 0 ? faults.splice(index, 1)[0] : undefined
    if (fault?.mode === 'drop') throw new TypeError('fetch failed')
    if (fault?.mode === 'status') return json({ code: fault.code }, fault.status ?? 500)
    const response = await handle(url, init)
    if (fault?.mode === 'lose') throw new TypeError('network connection lost')
    return response
  }
  return {
    fetch: fetch as typeof globalThis.fetch,
    objects,
    log,
    requests,
    fault: (fault: Fault) => faults.push(fault),
    setOffline: (value: boolean) => {
      offline = value
    },
    /** What the Control Plane's sweep does to an upload pending past the abandon window. */
    sweep(objectId: string) {
      const object = objects.get(objectId)
      if (object) object.state = 'released'
    },
    /** Everything a server or store operator could read. */
    everything: () =>
      JSON.stringify(log) +
      [...objects.values()].map((o) => Buffer.from(o.bytes ?? []).toString('latin1')).join('') +
      requests.map((request) => request.url + request.body).join(''),
  }
}

const entry = (key: RelaySigningKeyPair, kind: 'device' | 'session', deviceId?: string) => ({
  senderKeyId: key.keyId,
  kind,
  principalId: 'user-1',
  ...(deviceId ? { deviceId } : {}),
  signingPublicKey: key.publicKey,
  approvedAt: issuedAt,
})

export async function syncWorld() {
  const primary = await generateRelaySigningKeyPair('device')
  const laptop = await generateRelaySigningKeyPair('device')
  const phone = await generateRelaySigningKeyPair('session')
  const approved: RelaySigningKeyPair[] = []
  let revoked: { keyId: string; at: string } | undefined
  const ring = (revision: number) =>
    signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId,
        revision,
        issuedAt,
        primaryDeviceId: 'primary-device',
        primarySigningKeyId: primary.keyId,
        entries: [
          entry(primary, 'device', 'primary-device'),
          entry(laptop, 'device', 'laptop-device'),
          entry(phone, 'session'),
          ...approved.map((key) => entry(key, 'device', `device-${key.keyId}`)),
        ].map((row) =>
          revoked && row.senderKeyId === revoked.keyId ? { ...row, revokedAt: revoked.at } : row
        ),
      },
      primary
    )
  let keyring = await ring(1)
  const ck1 = await importContentKey(1, (await generateContentKey(1)).raw)
  const ck2 = await importContentKey(2, (await generateContentKey(2)).raw)
  let clock = Date.parse('2026-10-31T00:10:00.000Z')
  const now = () => new Date((clock += 1000))
  const server = syncServer(() => keyring, now)
  const held = new Map<string, readonly ContentKey[] | Error>()
  let revision = 1
  const client = (
    key: RelaySigningKeyPair,
    outbox?: DeviceSyncOutboxStore,
    kept?: readonly ContentKey[]
  ) =>
    createDeviceSync({
      fetch: server.fetch,
      authHeaders: () => ({ authorization: 'Bearer session-token' }),
      workspaceId: adeaWorkspaceId,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: () => key,
      keyring: () => keyring,
      contentKeys: async () => {
        const keys = held.get(key.keyId) ?? [ck1]
        if (keys instanceof Error) throw keys
        return keys
      },
      ...(kept ? { keptContentKeys: async () => kept } : {}),
      now,
      ...(outbox ? { outbox } : {}),
    })
  return {
    server,
    keys: { primary, laptop, phone },
    client,
    ck1,
    ck2,
    now,
    /** Hands `keys` to one device or session, newest first; an error makes reading them fail. */
    hold: (key: RelaySigningKeyPair, keys: readonly ContentKey[] | Error) =>
      held.set(key.keyId, keys),
    async revoke(key: RelaySigningKeyPair) {
      revoked = { keyId: key.keyId, at: new Date(clock).toISOString() }
      keyring = await ring((revision += 1))
    },
    /** The primary approves a new device key (a revoked device paired again, say). */
    async approve(key: RelaySigningKeyPair) {
      approved.push(key)
      keyring = await ring((revision += 1))
    },
    keyring: () => keyring,
  }
}

export const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    if (error instanceof TypeError) return 'SYNC_OFFLINE'
    return (error as { code?: string }).code ?? (error as Error).message
  }
  return 'accepted'
}

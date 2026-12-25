// The desktop synced folder (adea-ai/adea#1866), with its session history and artifacts: two devices sharing one in-memory sync route
// and object store converge on adds, edits and deletes, keep concurrent edits as conflict copies,
// refuse remote paths that would leave the folder, wait for a content key they lack, release
// history after 30 days, and never hand the server a name, a path or a byte of content.
import { describe, expect, mock, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  generateContentKey,
  importContentKey,
  wrapContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  generateRelaySigningKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  signAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  DeviceSyncError,
  newSyncItemId,
  SYNC_REQUEST_HEADER,
  SyncEntrySchema,
  verifySyncRequest,
  type SyncHlc,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync, DeviceSyncRequestError } from '@adea-ai/api-client/device-sync'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { derivedContentKey } from '../shell/src/pi-device/relay-content-keys'
import {
  keptSyncContentKeys,
  piSyncWrapsPath,
  syncContentKeys,
} from '../shell/src/pi-device/sync/content-keys'
import { codeOf, createPiSyncEngine, PI_SYNC_HISTORY_MS } from '../shell/src/pi-device/sync/engine'
import {
  conflictPath,
  PiSyncPathError,
  resolveInRoot,
  syncPathSegments,
} from '../shell/src/pi-device/sync/paths'
import { SYNC_FOLDER_MARK } from '../shell/src/pi-device/sync/folder'
import { readPiSyncState, writePiSyncState } from '../shell/src/pi-device/sync/state'
import {
  createPiSyncPublisher,
  type PiSyncSessionSource,
} from '../shell/src/pi-device/sync/publish'
import { createPiSyncRewrapper } from '../shell/src/pi-device/sync/rewrap'
import { piSyncSession } from '../shell/src/pi-device/sync/sessions'
import { harnessSyncSessions } from '../shell/src/pi-device/sync/harness-sessions'
import { createSyncedLibrary } from '@adea-ai/api-client/synced-library'
import type { HarnessRun, RuntimeEvent } from '../../../packages/types/src/dev-runtime'

const ADEA_WORKSPACE = '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const route = `/api/v1/workspaces/${ADEA_WORKSPACE}/sync/`
const DAY_MS = 24 * 60 * 60_000

const json = (body: unknown, status = 200) => Response.json(body, { status })

/** Polls `done` every 20 ms and fails, naming `what`, if it is still false after `timeoutMs`. */
async function until(done: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

/**
 * A quiet period for a negative check: the assertion after it is that no request was made, and
 * nothing signals "no request". Each window spans several reconcile/poll intervals.
 */
const quietPeriod = (ms: number) => Bun.sleep(ms)

type Stored = Record<string, unknown> & { seq: number; entryId: string; objectIds: string[] }
type SyncBody = {
  objectId: string
  objectIds: string[]
  size: number
  ciphertextSha256: string
  entries: Stored[]
  afterSeq: number
  limit?: number
}

/** An in-memory Adea sync route and object store that check what a real one checks. */
function fakeServer(keyring: AuthorizedSenderKeyring, now: () => Date) {
  const objects = new Map<
    string,
    { size: number; checksum: string; bytes?: Uint8Array<ArrayBuffer> }
  >()
  const log: Stored[] = []
  const released: string[] = []
  const requests: { url: string; headers: Headers; body: string }[] = []
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input), 'https://octy.ink')
    const headers = new Headers(init.headers)
    const raw = init.body ? new Uint8Array(init.body as Uint8Array) : new Uint8Array()
    requests.push({
      url: url.toString(),
      headers,
      body: Buffer.from(raw).toString('latin1'),
    })
    if (url.hostname === 'r2.example') {
      const objectId = url.pathname.split('/').at(-1) ?? ''
      const object = objects.get(objectId)
      if (!object) return new Response(null, { status: 404 })
      if (init.method === 'PUT') {
        if (
          headers.get('content-length') !== String(object.size) ||
          headers.get('x-amz-checksum-sha256') !== object.checksum ||
          raw.byteLength !== object.size
        )
          return new Response(null, { status: 403 })
        object.bytes = raw
        return new Response(null, { status: 200 })
      }
      return object.bytes ? new Response(object.bytes) : new Response(null, { status: 404 })
    }
    if (!url.pathname.startsWith(route)) return json({ code: 'NOT_FOUND' }, 404)
    let author
    try {
      author = await verifySyncRequest({
        header: headers.get(SYNC_REQUEST_HEADER),
        method: init.method ?? 'GET',
        path: url.pathname,
        body: raw,
        keyring,
        workspaceId: CP_WORKSPACE,
        now: now(),
      })
    } catch (error) {
      return json({ code: error instanceof DeviceSyncError ? error.code : 'SYNC_UNAVAILABLE' }, 401)
    }
    const request = JSON.parse(new TextDecoder().decode(raw)) as SyncBody
    switch (url.pathname.slice(route.length)) {
      case 'uploads': {
        const { objectId, size, ciphertextSha256 } = request
        const checksum = Buffer.from(ciphertextSha256.slice(7), 'hex').toString('base64')
        objects.set(objectId, { size, checksum })
        return json({
          objectId,
          url: `https://r2.example/sync/v1/${CP_WORKSPACE}/${objectId}`,
          headers: { 'content-length': String(size), 'x-amz-checksum-sha256': checksum },
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'commits': {
        const object = objects.get(request.objectId)
        if (!object?.bytes) return json({ code: 'SYNC_OBJECT_NOT_COMMITTED' }, 409)
        return json({ objectId: request.objectId, size: object.size })
      }
      case 'downloads': {
        const found = request.objectIds.filter((id) => objects.get(id)?.bytes)
        return json({
          downloads: found.map((objectId) => ({
            objectId,
            url: `https://r2.example/sync/v1/${CP_WORKSPACE}/${objectId}`,
            size: objects.get(objectId)!.size,
          })),
          missing: request.objectIds.filter((id) => !found.includes(id)),
          expiresAt: new Date(now().getTime() + 600_000).toISOString(),
        })
      }
      case 'releases':
        released.push(...request.objectIds)
        return json({ released: request.objectIds.length })
      case 'append': {
        if (request.entries.some((entry) => entry.authorKeyId !== author.senderKeyId))
          return json({ code: 'SYNC_AUTHOR_MISMATCH' }, 403)
        return json({
          entries: request.entries.map((entry) => {
            const seq = log.length + 1
            log.push({ ...entry, seq, createdAt: now().toISOString() })
            return { entryId: entry.entryId, seq }
          }),
        })
      }
      case 'log': {
        const { afterSeq, limit = 500 } = request
        return json({
          entries: log.filter((entry) => entry.seq > afterSeq).slice(0, limit),
          headSeq: log.length,
        })
      }
      default:
        return json({ code: 'NOT_FOUND' }, 404)
    }
  }
  return { fetch: fetch as typeof globalThis.fetch, objects, log, released, requests }
}

/** Runs `then` after the server took each `action` and before its answer arrives. */
function during(server: { fetch: typeof fetch }, action: string, then: () => void) {
  const served = server.fetch
  server.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const answer = await served(input, init)
    if (new URL(String(input), 'https://octy.ink').pathname.endsWith(`/${action}`)) then()
    return answer
  }) as typeof fetch
}

async function world(
  extra: Partial<Record<'a' | 'b', Partial<Parameters<typeof createPiSyncEngine>[0]>>> = {}
) {
  const keys = {
    a: await generateRelaySigningKeyPair('device'),
    b: await generateRelaySigningKeyPair('device'),
  }
  const entry = (key: RelaySigningKeyPair, deviceId: string) => ({
    senderKeyId: key.keyId,
    kind: 'device' as const,
    principalId: 'user:user-1',
    deviceId,
    signingPublicKey: key.publicKey,
    approvedAt: '2026-10-31T00:00:00.000Z',
  })
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: CP_WORKSPACE,
      revision: 1,
      issuedAt: '2026-10-31T00:00:00.000Z',
      primaryDeviceId: 'device-a',
      primarySigningKeyId: keys.a.keyId,
      entries: [entry(keys.a, 'device-a'), entry(keys.b, 'device-b')],
    },
    keys.a
  )
  const ck1 = await importContentKey(1, (await generateContentKey(1)).raw)
  const ck2 = await importContentKey(2, (await generateContentKey(2)).raw)
  const clock = { ms: Date.parse('2026-10-31T00:10:00.000Z') }
  // Every reading moves on, so each write is later than the last one any device saw.
  const now = () => new Date((clock.ms += 1000))
  const server = fakeServer(keyring, now)
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-'))
  const client = (key: RelaySigningKeyPair, held: () => readonly ContentKey[], hlc?: SyncHlc) =>
    createDeviceSync({
      // Read at each call, so a test can put something in front of the server later.
      fetch: ((...args: Parameters<typeof fetch>) => server.fetch(...args)) as typeof fetch,
      authHeaders: () => ({ authorization: 'Desktop session-token' }),
      workspaceId: ADEA_WORKSPACE,
      controlPlaneWorkspaceId: CP_WORKSPACE,
      signingKey: () => key,
      keyring: () => keyring,
      contentKeys: async () => held(),
      now,
      ...(hlc ? { hlc } : {}),
    })
  const device = (name: 'a' | 'b') => {
    const key = keys[name]
    const root = join(directory, name, 'Synced')
    const statePath = join(directory, name, 'state.json')
    const logs: string[] = []
    const held = { keys: [ck1] as readonly ContentKey[] }
    const engine = createPiSyncEngine({
      root,
      statePath,
      keyId: key.keyId,
      now,
      watch: false,
      log: (code) => logs.push(code),
      client: (hlc) => client(key, () => held.keys, hlc),
      ...extra[name],
    })
    const file = (path: string) => join(root, ...path.split('/'))
    return {
      key,
      root,
      statePath,
      logs,
      held,
      engine,
      sync: () => engine.syncOnce(),
      write(path: string, text: string) {
        mkdirSync(join(file(path), '..'), { recursive: true })
        writeFileSync(file(path), text)
      },
      read: (path: string) => readFileSync(file(path), 'utf8'),
      exists: (path: string) => existsSync(file(path)),
      file,
      /** Every file in the folder, temporary ones included. */
      list(): string[] {
        const out: string[] = []
        const walk = (at: string, prefix: string) => {
          for (const item of readdirSync(at, { withFileTypes: true })) {
            if (item.name === SYNC_FOLDER_MARK) continue
            const path = prefix ? `${prefix}/${item.name}` : item.name
            if (item.isDirectory()) walk(join(at, item.name), path)
            else out.push(path)
          }
        }
        if (existsSync(root)) walk(root, '')
        return out.toSorted()
      },
    }
  }
  return {
    server,
    a: device('a'),
    b: device('b'),
    ck1,
    ck2,
    clock,
    directory,
    /** A raw client signing as device A, to write entries the engine itself would never write. */
    rawA: () => client(keys.a, () => [ck1]),
    /** A client signing as device B, as a browser session reads the log with a key it holds. */
    rawB: () => client(keys.b, () => [ck1]),
    /** A client signing as either device, holding only the content keys `held` returns. */
    raw: (name: 'a' | 'b', held: () => readonly ContentKey[]) => client(keys[name], held),
    now,
  }
}

describe('desktop synced folder', () => {
  test('two devices converge on adds, edits and deletes, with mtimes and no temporary files', async () => {
    const w = await world()
    w.a.write('notes.md', 'hello from A')
    w.a.write('docs/plan.txt', 'plan v1')
    w.a.write('.DS_Store', 'finder noise')
    w.a.write('draft.tmp', 'half written')
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(await w.b.sync()).toEqual({ status: 'synced' })
    expect(w.b.list()).toEqual(['docs/plan.txt', 'notes.md'])
    expect(w.b.read('notes.md')).toBe('hello from A')
    expect(w.b.read('docs/plan.txt')).toBe('plan v1')
    expect(Math.floor(lstatSync(w.b.file('notes.md')).mtimeMs)).toBe(
      Math.floor(lstatSync(w.a.file('notes.md')).mtimeMs)
    )

    w.b.write('notes.md', 'hello, edited on device B')
    await w.b.sync()
    await w.a.sync()
    expect(w.a.read('notes.md')).toBe('hello, edited on device B')

    rmSync(w.a.file('docs/plan.txt'))
    await w.a.sync()
    await w.b.sync()
    expect(w.b.exists('docs/plan.txt')).toBe(false)
    expect(w.a.list()).toEqual(['.DS_Store', 'draft.tmp', 'notes.md'])
    expect(w.b.list()).toEqual(['notes.md'])

    // Nothing changed, so another round writes nothing.
    const entries = w.server.log.length
    await w.a.sync()
    await w.b.sync()
    expect(w.server.log.length).toBe(entries)
    const state = readPiSyncState(w.b.statePath)
    expect(state.cursor).toBe(entries)
    // The clock is persisted with the cursor, at or past the newest write B saw.
    expect(state.hlc?.wallMs).toBeGreaterThan(0)
    expect(w.a.logs).toEqual([])
    expect(w.b.logs).toEqual([])
  })

  test('a concurrent edit keeps the winner at the path and the other version as a conflict copy', async () => {
    const w = await world()
    w.a.write('x.txt', 'base')
    await w.a.sync()
    await w.b.sync()
    w.a.write('x.txt', 'edit by A')
    w.b.write('x.txt', 'edit by B, a little longer')
    await w.a.sync()
    // B saw A's edit first, so its own is later and wins; A's version is kept beside it.
    await w.b.sync()
    const copy = conflictPath('x.txt', w.a.key.keyId)
    expect(copy).toBe(`x (conflict ${w.a.key.keyId.slice(4, 12)}).txt`)
    expect(w.b.read('x.txt')).toBe('edit by B, a little longer')
    expect(w.b.read(copy)).toBe('edit by A')

    // A wrote the losing version: it makes the copy an item of its own and merges the heads.
    await w.a.sync()
    await w.b.sync()
    for (const device of [w.a, w.b]) {
      expect(device.list()).toEqual([copy, 'x.txt'])
      expect(device.read('x.txt')).toBe('edit by B, a little longer')
      expect(device.read(copy)).toBe('edit by A')
      const items = Object.values(readPiSyncState(device.statePath).items)
      expect(items.map((item) => item.path).toSorted()).toEqual([copy, 'x.txt'])
      expect(items.every((item) => item.heads.length === 1 && !item.copies)).toBe(true)
    }
    const entries = w.server.log.length
    await w.a.sync()
    await w.b.sync()
    expect(w.server.log.length).toBe(entries)
  })

  test('a file changed again while its last write is on its way never comes back beside itself', async () => {
    const w = await world()
    w.a.write('edited.txt', 'one')
    w.a.write('deleted.txt', 'one')
    await w.a.sync()
    await w.b.sync()
    w.a.write('edited.txt', 'two')
    w.a.write('deleted.txt', 'two')
    let landed = 0
    during(w.server, 'append', () => {
      // Both second versions landed; the person goes on before the round reads them back.
      if ((landed += 1) !== 2) return
      w.a.write('edited.txt', 'three')
      rmSync(w.a.file('deleted.txt'))
    })
    for (const device of [w.a, w.b, w.a, w.b]) await device.sync()
    for (const device of [w.a, w.b]) {
      expect(device.list()).toEqual(['edited.txt'])
      expect(device.read('edited.txt')).toBe('three')
    }
  })

  test('a file changed or deleted while its new version downloads is not overwritten', async () => {
    const w = await world()
    w.a.write('edited.txt', 'one')
    w.a.write('gone.txt', 'one')
    await w.a.sync()
    await w.b.sync()
    w.a.write('edited.txt', 'from A')
    rmSync(w.a.file('gone.txt'))
    await w.a.sync()
    let edited = false
    during(w.server, 'downloads', () => {
      if (edited) return
      edited = true
      // The round already looked at both files and found them unchanged.
      w.b.write('edited.txt', 'from B, typed meanwhile')
      w.b.write('gone.txt', 'still wanted on B')
    })
    for (const device of [w.b, w.a, w.b, w.a]) await device.sync()
    for (const device of [w.a, w.b]) {
      const texts = device.list().map((path) => device.read(path))
      expect(texts.toSorted()).toEqual(['from A', 'from B, typed meanwhile', 'still wanted on B'])
    }
  })

  test('a change made while a newer version could not be downloaded keeps that version too', async () => {
    const w = await world()
    w.a.write('note.txt', 'one')
    await w.a.sync()
    await w.b.sync()
    w.a.write('note.txt', 'from A')
    await w.a.sync()
    const served = w.server.fetch
    w.server.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith('/downloads') ? json({}, 503) : served(input, init)) as typeof fetch
    // The entry arrives, its bytes do not: B's folder still holds the first version.
    await w.b.sync()
    expect(w.b.read('note.txt')).toBe('one')
    w.b.write('note.txt', 'from B')
    await w.b.sync()
    w.server.fetch = served
    for (const device of [w.b, w.a, w.b, w.a]) await device.sync()
    for (const device of [w.a, w.b]) {
      const texts = device.list().map((path) => device.read(path))
      expect(texts.toSorted()).toEqual(['from A', 'from B'])
    }
  })

  test('an edit whose answer was lost does not let the next edit replace a version never seen', async () => {
    const w = await world()
    w.a.write('note.txt', 'one')
    await w.a.sync()
    await w.b.sync()
    w.a.write('note.txt', 'from A')
    await w.a.sync()
    w.b.write('note.txt', 'from B')
    let lost = false
    during(w.server, 'append', () => {
      if (lost) return
      lost = true
      throw new TypeError('network connection lost')
    })
    await w.b.sync()
    // B's write landed all the same. This round finds it, and A's version is not in B's folder yet.
    await w.b.sync()
    w.b.write('note.txt', 'from B again')
    for (const device of [w.b, w.a, w.b, w.a]) await device.sync()
    for (const device of [w.a, w.b]) {
      const texts = device.list().map((path) => device.read(path))
      expect(texts.toSorted()).toEqual(['from A', 'from B again'])
    }
  })

  test('status reports the last round, when it ended, and the conflict copies kept', async () => {
    const w = await world()
    expect(w.b.engine.status()).toEqual({ state: 'starting', conflicts: 0 })
    w.a.write('x.txt', 'base')
    await w.a.sync()
    await w.b.sync()
    expect(w.b.engine.status()).toMatchObject({ state: 'synced', conflicts: 0 })
    expect(Date.parse(w.b.engine.status().lastSyncedAt ?? '')).toBeGreaterThan(0)
    w.a.write('x.txt', 'edit by A')
    w.b.write('x.txt', 'edit by B, a little longer')
    await w.a.sync()
    await w.b.sync()
    expect(w.b.engine.status()).toMatchObject({ state: 'synced', conflicts: 1 })
    w.a.engine.stop()
    expect(w.a.engine.status().state).toBe('stopped')
  })

  test('status tells offline and a full quota apart from other failures, and reads usage', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-status-'))
    let made = 0
    const engine = (client: Record<string, unknown>) => {
      made += 1
      const root = join(directory, `root-${made}`)
      const instance = createPiSyncEngine({
        root,
        statePath: join(directory, `state-${made}.json`),
        keyId: 'key_status',
        watch: false,
        log: () => undefined,
        client: () =>
          ({
            clock: () => undefined,
            pull: async () => ({ entries: [], rejected: [], cursor: 0, waitingForKey: false }),
            putObject: async () => {
              throw new DeviceSyncRequestError('SYNC_QUOTA_EXCEEDED', 413)
            },
            deleteItem: async () => ({ entryId: 'unused' }),
            getObject: async () => new Uint8Array(),
            release: async () => undefined,
            usage: async () => ({ usedBytes: 10, quotaBytes: 10 }),
            ...client,
          }) as never,
      })
      return { instance, root }
    }
    try {
      const offline = engine({
        pull: async () => {
          throw new TypeError('fetch failed')
        },
      }).instance
      expect(await offline.syncOnce()).toEqual({ status: 'failed', code: 'SYNC_OFFLINE' })
      expect(offline.status().state).toBe('offline')

      // A put refused for quota is logged per file; the round still reads as storage full.
      const full = engine({})
      mkdirSync(full.root, { recursive: true })
      writeFileSync(join(full.root, 'big.txt'), 'too much')
      await full.instance.syncOnce()
      expect(full.instance.status().state).toBe('storage_full')
      expect(await full.instance.usage()).toEqual({ usedBytes: 10, quotaBytes: 10 })

      const broken = engine({
        pull: async () => {
          throw new DeviceSyncRequestError('SYNC_UNAVAILABLE', 503)
        },
      }).instance
      await broken.syncOnce()
      expect(broken.status().state).toBe('failed')
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  test('a device Adea does not know asks its manager devices once and shows the fingerprint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-approval-'))
    const clock = { ms: Date.parse('2026-10-31T00:00:00.000Z') }
    const asked: string[] = []
    let known = false
    let answer: { fingerprint: string; expiresAt: string } | 'manager' | 'refused' = {
      fingerprint: 'ab12-cd34',
      expiresAt: '2026-10-31T00:10:00.000Z',
    }
    const logs: string[] = []
    const engine = createPiSyncEngine({
      root: join(directory, 'root'),
      statePath: join(directory, 'state.json'),
      keyId: 'key_new_machine',
      watch: false,
      now: () => new Date(clock.ms),
      log: (code) => logs.push(code),
      requestApproval: async () => {
        asked.push(new Date(clock.ms).toISOString())
        return answer
      },
      client: () =>
        ({
          clock: () => undefined,
          pull: async () => {
            if (!known) throw new DeviceSyncRequestError('SYNC_AUTHOR_UNKNOWN', 401)
            return { entries: [], rejected: [], cursor: 0, waitingForKey: false }
          },
          putObject: async () => ({ entryId: 'unused' }),
          deleteItem: async () => ({ entryId: 'unused' }),
          getObject: async () => new Uint8Array(),
          release: async () => undefined,
        }) as never,
    })
    try {
      expect(await engine.syncOnce()).toEqual({
        status: 'waiting_for_approval',
        code: 'SYNC_AUTHOR_UNKNOWN',
      })
      expect(engine.status()).toEqual({
        state: 'waiting_for_approval',
        conflicts: 0,
        approval: { fingerprint: 'ab12-cd34', expiresAt: '2026-10-31T00:10:00.000Z' },
      })
      // A pending request is not asked again until it expires.
      clock.ms += 60_000
      await engine.syncOnce()
      expect(asked).toHaveLength(1)
      clock.ms += 10 * 60_000
      await engine.syncOnce()
      expect(asked).toHaveLength(2)

      // Once the primary device adds the key, sync runs and the approval is gone.
      known = true
      await engine.syncOnce()
      expect(engine.status()).toMatchObject({ state: 'synced' })
      expect(engine.status()).not.toHaveProperty('approval')

      // A refused request is a failure the log names, never a pending approval.
      known = false
      answer = 'refused'
      expect(await engine.syncOnce()).toEqual({ status: 'failed', code: 'SYNC_AUTHOR_UNKNOWN' })
      expect(engine.status().state).toBe('failed')
      expect(logs).toContain('SYNC_APPROVAL_REFUSED')
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  test('refuses remote paths that leave the folder, pass through a link, or name a drive', async () => {
    for (const path of [
      '../escape.txt',
      'a/../../escape.txt',
      '/etc/passwd',
      'C:/Windows/evil.txt',
      'a\\..\\evil.txt',
      'a//b',
      './a',
      'a/.DS_Store',
      '',
    ])
      expect(syncPathSegments(path)).toBeUndefined()
    expect(syncPathSegments('docs/a b/c.txt')).toEqual(['docs', 'a b', 'c.txt'])

    const w = await world()
    const outside = join(w.directory, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'not for syncing')
    mkdirSync(w.b.root, { recursive: true })
    symlinkSync(outside, w.b.file('link'))
    expect(() => resolveInRoot(w.b.root, 'link/evil.txt')).toThrow(PiSyncPathError)

    // A real folder on A named like B's link, and a drive-lettered path only a raw client writes.
    w.a.write('link/evil.txt', 'through the link')
    await w.a.sync()
    await w.rawA().putObject('files', newSyncItemId(), new Uint8Array([1]), {
      path: 'C:/evil.txt',
    })
    await w.b.sync()
    expect(readdirSync(outside)).toEqual(['secret.txt'])
    expect(w.b.exists('C:')).toBe(false)
    expect(w.b.logs).toContain('SYNC_PATH_LINK')
    expect(w.b.logs).toContain('SYNC_PATH_INVALID')
    // B's link is never followed outward either: nothing behind it reached A.
    await w.a.sync()
    expect(w.a.list()).toEqual(['link/evil.txt'])
  })

  test('waits at an entry under a content key it lacks, writes nothing meanwhile, then resumes', async () => {
    const w = await world()
    w.a.write('one.txt', 'under ck 1')
    await w.a.sync()
    w.a.held.keys = [w.ck2, w.ck1]
    w.a.write('two.txt', 'under ck 2')
    await w.a.sync()
    expect(w.server.log.map((entry) => entry.ckv)).toEqual([1, 2])

    w.b.write('local.txt', 'made on B')
    expect(await w.b.sync()).toEqual({ status: 'waiting_for_key' })
    expect(w.b.read('one.txt')).toBe('under ck 1')
    expect(w.b.exists('two.txt')).toBe(false)
    expect(w.b.logs).toEqual(['SYNC_WAITING_FOR_KEY'])
    expect(w.server.log.every((entry) => entry.authorKeyId === w.a.key.keyId)).toBe(true)
    expect(readPiSyncState(w.b.statePath).cursor).toBe(1)

    w.b.held.keys = [w.ck2, w.ck1]
    expect(await w.b.sync()).toEqual({ status: 'synced' })
    expect(w.b.read('two.txt')).toBe('under ck 2')
    await w.a.sync()
    expect(w.a.read('local.txt')).toBe('made on B')
  })

  test('releases a replaced version once it has been history for 30 days', async () => {
    const w = await world()
    w.a.write('r.txt', 'version 1')
    await w.a.sync()
    w.a.write('r.txt', 'version two, longer')
    await w.a.sync()
    const [first, second] = w.server.log.map((entry) => entry.objectIds[0])
    expect(w.server.released).toEqual([])

    w.clock.ms += PI_SYNC_HISTORY_MS - DAY_MS
    await w.a.sync()
    expect(w.server.released).toEqual([])
    w.clock.ms += 2 * DAY_MS
    await w.a.sync()
    expect(w.server.released).toEqual([first!])
    expect(w.server.released).not.toContain(second)
    expect(readPiSyncState(w.a.statePath).superseded).toEqual([])
  })

  test('a catch-up pull keeps one history record per object and its original timestamp', async () => {
    const w = await world()
    w.a.write('r.txt', 'version 1')
    await w.a.sync()
    w.a.write('r.txt', 'version two, longer')
    await w.a.sync()
    w.a.write('r.txt', 'version three, longer again')
    await w.a.sync()
    const [first, second] = w.server.log.map((entry) => entry.objectIds[0]!)
    const at = w.now().toISOString()
    writePiSyncState(w.b.statePath, {
      version: 1,
      cursor: 0,
      items: {},
      superseded: [{ objectId: first!, at }],
    })

    expect(await w.b.sync()).toEqual({ status: 'synced' })
    expect(w.b.read('r.txt')).toBe('version three, longer again')
    const history = readPiSyncState(w.b.statePath).superseded
    expect(history.map((entry) => entry.objectId)).toEqual([first!, second!])
    expect(history[0]!.at).toBe(at)
  })

  test('shared object history is recorded once across items and later pulls', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-history-'))
    const statePath = join(directory, 'state.json')
    let pulls = 0
    let time = Date.parse('2026-10-31T00:10:00.000Z')
    const keyId = `dpk_${'a'.repeat(32)}`
    const objectId = `sob_${'b'.repeat(32)}`
    const entriesFor = (number: number) => {
      const itemId = `sit_${number.toString(16).padStart(32, '0')}`
      const putId = `sen_${(number * 2).toString(16).padStart(32, '0')}`
      const common = {
        entryVersion: 1,
        namespace: 'files',
        itemId,
        hlc: { wallMs: time, counter: 0, node: keyId },
      }
      return [
        {
          ...common,
          kind: 'put',
          entryId: putId,
          objectId,
          path: `${itemId}.txt`,
          parents: [],
          dataKey: { ckv: 1, nonce: 'A'.repeat(16), ciphertext: 'A' },
          plaintextSha256: `sha256:${'c'.repeat(64)}`,
          size: 1,
        },
        {
          ...common,
          kind: 'delete',
          entryId: `sen_${(number * 2 + 1).toString(16).padStart(32, '0')}`,
          parents: [putId],
        },
      ].map((entry) => ({ ...SyncEntrySchema.parse(entry), authorKeyId: keyId }))
    }
    const client = {
      clock: () => undefined,
      pull: async () => {
        pulls += 1
        return {
          entries: pulls === 1 ? [...entriesFor(1), ...entriesFor(2)] : entriesFor(3),
          rejected: [],
          cursor: pulls === 1 ? 4 : 6,
          waitingForKey: true,
        }
      },
    } as unknown as ReturnType<Parameters<typeof createPiSyncEngine>[0]['client']>
    const engine = createPiSyncEngine({
      root: join(directory, 'folder'),
      statePath,
      keyId,
      client: () => client,
      now: () => new Date(time),
      watch: false,
      reconcile: false,
      log: () => undefined,
    })
    try {
      expect(await engine.syncOnce()).toEqual({ status: 'waiting_for_key' })
      expect(readPiSyncState(statePath).superseded).toEqual([
        { objectId, at: new Date(time).toISOString() },
      ])
      time += 60_000
      expect(await engine.syncOnce()).toEqual({ status: 'waiting_for_key' })
      expect(readPiSyncState(statePath).superseded).toEqual([
        { objectId, at: new Date(time - 60_000).toISOString() },
      ])
    } finally {
      engine.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('start syncs at once and again soon after the folder changes; stop ends both', async () => {
    const w = await world()
    const engine = createPiSyncEngine({
      root: w.a.root,
      statePath: join(w.directory, 'watched.json'),
      // Keep this gate native-only; reconciliation has its own acceptance below.
      reconcile: false,
      keyId: w.a.key.keyId,
      client: () => w.rawA(),
      intervalMs: 60_000,
      debounceMs: 20,
      log: () => undefined,
    })
    try {
      engine.start()
      await until(() => existsSync(join(w.directory, 'watched.json')), 'the first state write')
      w.a.write('watched.txt', 'seen by the watcher')
      await until(() => w.server.log.length === 1, 'the watched write to sync')
      expect(w.server.log).toHaveLength(1)
      engine.stop()
      expect(await engine.syncOnce()).toEqual({ status: 'stopped' })
    } finally {
      engine.stop()
    }
  })

  test('an unavailable folder fails the round without publishing false deletions', async () => {
    const w = await world()
    w.a.write('retained.txt', 'must remain recoverable')
    await w.a.sync()
    rmSync(w.a.root, { recursive: true })
    expect((await w.a.sync()).status).toBe('failed')
    expect(w.server.log).toHaveLength(1)
    await w.b.sync()
    expect(w.b.read('retained.txt')).toBe('must remain recoverable')
    w.a.write('retained.txt', 'readable again')
    expect((await w.a.sync()).status).toBe('synced')
    await w.b.sync()
    expect(w.b.read('retained.txt')).toBe('readable again')
  })

  test('another synced folder is filled from the log and deletes nothing on the other machines', async () => {
    const w = await world()
    w.a.write('notes.md', 'kept everywhere')
    w.a.write('docs/plan.txt', 'plan v1')
    await w.a.sync()
    await w.b.sync()
    w.a.engine.stop()
    const root = join(w.directory, 'a', 'Elsewhere')
    mkdirSync(root, { recursive: true })
    // One file was already copied there by hand.
    writeFileSync(join(root, 'notes.md'), 'kept everywhere')
    const moved = createPiSyncEngine({
      root,
      statePath: w.a.statePath,
      keyId: w.a.key.keyId,
      now: w.now,
      watch: false,
      log: () => undefined,
      client: () => w.rawA(),
    })
    expect((await moved.syncOnce()).status).toBe('synced')
    expect(readFileSync(join(root, 'docs/plan.txt'), 'utf8')).toBe('plan v1')
    expect(readdirSync(root).toSorted()).toEqual([SYNC_FOLDER_MARK, 'docs', 'notes.md'])
    expect(w.server.log).toHaveLength(2)
    await w.b.sync()
    expect(w.b.list()).toEqual(['docs/plan.txt', 'notes.md'])
    // The folder left behind keeps its files, and the new one syncs as usual from here.
    expect(w.a.list()).toEqual(['docs/plan.txt', 'notes.md'])
    rmSync(join(root, 'notes.md'))
    await moved.syncOnce()
    await w.b.sync()
    expect(w.b.list()).toEqual(['docs/plan.txt'])
  })

  test('a synced folder gone while Adea was closed comes back instead of being deleted everywhere', async () => {
    const w = await world()
    w.a.write('retained.txt', 'must remain')
    await w.a.sync()
    await w.b.sync()
    w.a.engine.stop()
    rmSync(w.a.root, { recursive: true })
    const reopened = createPiSyncEngine({
      root: w.a.root,
      statePath: w.a.statePath,
      keyId: w.a.key.keyId,
      now: w.now,
      watch: false,
      log: () => undefined,
      client: () => w.rawA(),
    })
    expect((await reopened.syncOnce()).status).toBe('synced')
    expect(w.a.read('retained.txt')).toBe('must remain')
    await w.b.sync()
    expect(w.b.read('retained.txt')).toBe('must remain')
  })

  test('turning sync off in the middle of a round sends nothing more', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let puts = 0
    const w = await world()
    const engine = createPiSyncEngine({
      root: w.a.root,
      statePath: w.a.statePath,
      keyId: w.a.key.keyId,
      now: w.now,
      watch: false,
      log: () => undefined,
      client: () => {
        const real = w.rawA()
        return {
          ...real,
          putObject: async (...args: Parameters<typeof real.putObject>) => {
            puts += 1
            if (puts === 1) await held
            return real.putObject(...args)
          },
        }
      },
    })
    for (const name of ['1.txt', '2.txt', '3.txt']) w.a.write(name, name)
    const round = engine.syncOnce()
    await until(() => puts === 1, 'the first upload')
    engine.stop()
    // On again before that upload answered: each file is still one item, sent once.
    const again = createPiSyncEngine({
      root: w.a.root,
      statePath: w.a.statePath,
      keyId: w.a.key.keyId,
      now: w.now,
      watch: false,
      log: () => undefined,
      client: () => w.rawA(),
    })
    const next = again.syncOnce()
    release()
    await round
    expect(puts).toBe(1)
    await next
    await w.b.sync()
    expect(w.b.list()).toEqual(['1.txt', '2.txt', '3.txt'])
    expect(w.server.log).toHaveLength(3)
  })

  test('a nested directory read failure preserves remote versions and recovers without false deletes', async () => {
    if (process.env.ADEA_SYNC_NESTED_READ_FAILURE !== '1') {
      const child = Bun.spawn(
        [
          process.execPath,
          'test',
          import.meta.path,
          '--test-name-pattern',
          'a nested directory read failure preserves remote versions and recovers without false deletes$',
        ],
        {
          env: { ...process.env, ADEA_SYNC_NESTED_READ_FAILURE: '1' },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      )
      const timer = setTimeout(() => child.kill('SIGKILL'), 3_000)
      try {
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({ exit, stdout, stderr }).toMatchObject({ exit: 0 })
        expect(stderr).toContain('1 pass')
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await child.exited
      }
      return
    }
    // A child-process-only filesystem fault: no global mock leaks to other tests.
    const filesystem = await import('node:fs')
    const promises = await import('node:fs/promises')
    const readDirectory = promises.readdir
    const w = await world()
    w.a.write('root.txt', 'root before')
    w.a.write('nested/keep.txt', 'nested before')
    await w.a.sync()
    const previous = readPiSyncState(w.a.statePath)
    w.a.write('root.txt', 'root after')
    w.a.write('nested/keep.txt', 'nested after')
    const refusedDirectory = filesystem.realpathSync(join(w.a.root, 'nested'))
    let refuse = true
    // The folder scan lists directories asynchronously.
    mock.module('node:fs/promises', () => ({
      ...promises,
      readdir: (...args: Parameters<typeof readDirectory>) => {
        if (refuse && String(args[0]) === refusedDirectory)
          return Promise.reject(Object.assign(new Error('private path'), { code: 'EACCES' }))
        return readDirectory(...args)
      },
    }))
    try {
      expect((await w.a.sync()).status).toBe('failed')
      expect(w.server.log).toHaveLength(2)
      expect(readPiSyncState(w.a.statePath).items).toEqual(previous.items)
      refuse = false
      expect((await w.a.sync()).status).toBe('synced')
      await w.b.sync()
      expect(w.b.read('root.txt')).toBe('root after')
      expect(w.b.read('nested/keep.txt')).toBe('nested after')
      expect(w.server.log).toHaveLength(4)
      expect(w.a.logs.join(' ')).not.toContain('private path')
    } finally {
      refuse = false
    }
  })

  test('legacy sync state verifies metadata once without creating a duplicate remote version', async () => {
    const w = await world()
    w.a.write('legacy.txt', 'unchanged')
    await w.a.sync()
    const legacy = readPiSyncState(w.a.statePath)
    for (const item of Object.values(legacy.items)) delete item.metadata
    writePiSyncState(w.a.statePath, legacy)
    const restarted = createPiSyncEngine({
      root: w.a.root,
      statePath: w.a.statePath,
      keyId: w.a.key.keyId,
      client: () => w.rawA(),
      watch: false,
      log: () => undefined,
    })
    expect(await restarted.syncOnce()).toEqual({ status: 'synced' })
    expect(w.server.log).toHaveLength(1)
    expect(
      Object.values(readPiSyncState(w.a.statePath).items).every(
        (item) => typeof item.metadata === 'string'
      )
    ).toBe(true)
    restarted.stop()
  })

  test('same-size atomic replacements with preserved mtime still sync new content', async () => {
    const w = await world()
    w.a.write('replace.txt', 'old')
    utimesSync(w.a.file('replace.txt'), new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    await w.a.sync()
    const old = lstatSync(w.a.file('replace.txt'))
    w.a.write('replacement.tmp', 'new')
    utimesSync(w.a.file('replacement.tmp'), old.atime, old.mtime)
    renameSync(w.a.file('replacement.tmp'), w.a.file('replace.txt'))
    await w.a.sync()
    await w.b.sync()
    expect(w.b.read('replace.txt')).toBe('new')
    expect(w.server.log).toHaveLength(2)
  })

  test('native watching remains usable when reconciler initialization fails', async () => {
    if (process.env.ADEA_SYNC_RECONCILE_INIT_FAILURE !== '1') {
      const child = Bun.spawn(
        [
          process.execPath,
          'test',
          import.meta.path,
          '--test-name-pattern',
          'native watching remains usable when reconciler initialization fails$',
        ],
        {
          env: { ...process.env, ADEA_SYNC_RECONCILE_INIT_FAILURE: '1' },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      )
      const timer = setTimeout(() => child.kill('SIGKILL'), 6_000)
      try {
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({ exit, stdout, stderr }).toMatchObject({ exit: 0 })
        expect(stderr).toContain('1 pass')
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await child.exited
      }
      return
    }
    const filesystem = await import('node:fs')
    const readStat = filesystem.lstatSync
    const w = await world()
    mkdirSync(w.a.root, { recursive: true })
    const root = filesystem.realpathSync(w.a.root)
    let failInitialization = true
    let nativeEvent!: (event: string, name: string) => void
    mock.module('node:fs', () => ({
      ...filesystem,
      watch: (_root: string, _options: unknown, listener: typeof nativeEvent) => {
        nativeEvent = listener
        return { on: () => undefined, close: () => undefined }
      },
      lstatSync: (...args: Parameters<typeof readStat>) => {
        if (failInitialization && String(args[0]) === root) {
          failInitialization = false
          throw new Error('transient initialization failure')
        }
        return readStat(...args)
      },
    }))
    const logs: string[] = []
    const engine = createPiSyncEngine({
      root: w.a.root,
      statePath: join(w.directory, 'init-failed.json'),
      keyId: w.a.key.keyId,
      client: () => w.rawA(),
      intervalMs: 60_000,
      debounceMs: 20,
      log: (code) => logs.push(code),
    })
    try {
      engine.start()
      await until(() => engine.status().state === 'synced', 'the first sync')
      expect(logs).toContain('SYNC_RECONCILE_UNAVAILABLE')
      w.a.write('native.txt', 'still observed')
      nativeEvent('rename', 'native.txt')
      await until(() => w.server.log.length === 1, 'the native event to sync')
    } finally {
      engine.stop()
    }
  }, 8_000)

  test('a delayed duplicate native callback makes no cloud request after reconciliation', async () => {
    if (process.env.ADEA_SYNC_LATE_NATIVE_EVENT !== '1') {
      const child = Bun.spawn(
        [
          process.execPath,
          'test',
          import.meta.path,
          '--test-name-pattern',
          'a delayed duplicate native callback makes no cloud request after reconciliation$',
        ],
        {
          env: { ...process.env, ADEA_SYNC_LATE_NATIVE_EVENT: '1' },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      )
      // The child is a whole `bun test` process; on a saturated CI runner it took over 8s to start (Nov 13).
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
      try {
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({ exit, stdout, stderr }).toMatchObject({ exit: 0 })
        expect(stderr).toContain('1 pass')
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await child.exited
      }
      return
    }
    const filesystem = await import('node:fs')
    let nativeEvent!: (event: string, name: string) => void
    mock.module('node:fs', () => ({
      ...filesystem,
      watch: (_root: string, _options: unknown, listener: typeof nativeEvent) => {
        nativeEvent = listener
        return { on: () => undefined, close: () => undefined }
      },
    }))
    const w = await world()
    const engine = createPiSyncEngine({
      root: w.a.root,
      statePath: join(w.directory, 'delayed.json'),
      keyId: w.a.key.keyId,
      client: () => w.rawA(),
      intervalMs: 60_000,
      debounceMs: 20,
      reconcileIntervalMs: 100,
      log: () => undefined,
    })
    try {
      engine.start()
      await until(() => engine.status().state === 'synced', 'the first sync', 15_000)
      w.a.write('late.txt', 'already reconciled')
      await until(
        () => w.server.log.length === 1 && engine.status().state === 'synced',
        'the reconciled write to sync',
        15_000
      )
      await quietPeriod(300)
      const requests = w.server.requests.length
      // Deliver the real callback seam late, after metadata already caused the sync.
      nativeEvent('change', 'late.txt')
      await quietPeriod(100)
      expect(w.server.requests).toHaveLength(requests)
      await quietPeriod(250)
      expect(w.server.requests).toHaveLength(requests)
      // A hint for a genuinely new write still converges within the unchanged deadline.
      w.a.write('new.txt', 'not yet reconciled')
      nativeEvent('rename', 'new.txt')
      await until(
        () => w.server.log.length === 2 && engine.status().state === 'synced',
        'the new write to sync',
        15_000
      )
      engine.stop()
      const stoppedRequests = w.server.requests.length
      nativeEvent('change', 'new.txt')
      await quietPeriod(100)
      expect(w.server.requests).toHaveLength(stoppedRequests)
    } finally {
      engine.stop()
    }
  }, 90_000)

  for (const nativeWatch of [false, true])
    test(`local reconciliation syncs before the remote pull interval (native watch: ${nativeWatch})`, async () => {
      const w = await world()
      const engine = createPiSyncEngine({
        root: w.a.root,
        statePath: join(w.directory, 'reconciled.json'),
        keyId: w.a.key.keyId,
        client: () => w.rawA(),
        intervalMs: 60_000,
        debounceMs: 20,
        reconcileIntervalMs: 100,
        watch: nativeWatch,
        log: () => undefined,
      })
      try {
        engine.start()
        await until(() => engine.status().state === 'synced', 'the first sync')
        w.a.write('nested/reconciled.txt', 'native watcher never reports this')
        await until(() => w.server.log.length === 1, 'the reconciled write to sync')
        await until(() => engine.status().state === 'synced', 'the round to settle')
        // Let the observer incorporate the write already handled by an in-flight round.
        await quietPeriod(300)
        const requests = w.server.requests.length
        await quietPeriod(300)
        expect(w.server.requests).toHaveLength(requests)
        engine.stop()
        w.a.write('after-stop.txt', 'must remain local')
        await quietPeriod(300)
        expect(w.server.log).toHaveLength(1)
        expect(await engine.syncOnce()).toEqual({ status: 'stopped' })
      } finally {
        engine.stop()
      }
    }, 10_000)

  test('periodic fallback syncs real changes when native watching is disabled', async () => {
    const w = await world()
    const statePath = join(w.directory, 'polling.json')
    const intervalMs = 100
    const engine = createPiSyncEngine({
      root: w.a.root,
      statePath,
      keyId: w.a.key.keyId,
      client: () => w.rawA(),
      intervalMs,
      watch: false,
      log: () => undefined,
    })
    try {
      engine.start()
      // State is saved before the initial round scans files; wait for full completion.
      await until(
        () => existsSync(statePath) && engine.status().state === 'synced',
        'the first round to finish'
      )
      expect(w.server.log).toHaveLength(0)
      w.a.write('polled.txt', 'seen by the periodic fallback')
      await until(() => w.server.log.length === 1, 'the polled write to sync')
      // Stop cancels future scheduling, not a round already writing its state.
      // Capture and drain that round before asserting that later changes stay local.
      const draining = engine.syncOnce()
      engine.stop()
      await draining
      expect(await engine.syncOnce()).toEqual({ status: 'stopped' })
      w.a.write('after-stop.txt', 'must not sync')
      await quietPeriod(intervalMs * 3)
      expect(w.server.log).toHaveLength(1)
    } finally {
      engine.stop()
    }
  })

  test('no plaintext name, path or content reaches the server or a log line', async () => {
    const w = await world()
    w.a.write('canary-dir-7c21/canary-name-7c21.txt', 'canary-body-7c21')
    await w.a.sync()
    await w.b.sync()
    w.b.write('canary-dir-7c21/canary-name-7c21.txt', 'canary-body-7c21 edited')
    w.a.write('canary-dir-7c21/canary-name-7c21.txt', 'canary-body-7c21 also edited')
    await w.b.sync()
    await w.a.sync()
    await w.b.sync()
    expect(w.b.read('canary-dir-7c21/canary-name-7c21.txt')).toContain('canary-body-7c21')

    const seen = [
      JSON.stringify(w.server.log),
      ...[...w.server.objects.values()].map((object) =>
        Buffer.from(object.bytes ?? []).toString('latin1')
      ),
      ...w.server.requests.flatMap((request) => [
        request.url,
        request.body,
        JSON.stringify([...request.headers.entries()]),
      ]),
      ...w.a.logs,
      ...w.b.logs,
    ].join('\n')
    // Every canary string contains "canary", which random hex ids and digests never spell; a
    // shorter hex-like token such as 7c21 does appear in them by chance.
    expect(seen).not.toContain('canary')
  })
})

describe('sync keys and codes', () => {
  test('the genesis device derives its versions from before managers; another device opens only wraps a manager signed', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-keys-'))
    const primaryIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 7))
    const deviceIdentity = derivePiDeviceIdentity(Buffer.alloc(32, 9))
    const primary = await relaySigningKeyPairFromSeed(
      'device',
      primaryIdentity.relaySecrets.signingSeed
    )
    const device = await relaySigningKeyPairFromSeed(
      'device',
      deviceIdentity.relaySecrets.signingSeed
    )
    const encryption = await relayEncryptionKeyPairFromPrivateKey(
      deviceIdentity.relaySecrets.encryptionPrivateKey
    )
    const keyring = await signAuthorizedSenderKeyring(
      {
        keyringVersion: 1,
        workspaceId: CP_WORKSPACE,
        revision: 1,
        issuedAt: '2026-10-31T00:00:00.000Z',
        primaryDeviceId: 'rnr_PRIMARY',
        primarySigningKeyId: primary.keyId,
        entries: [
          {
            senderKeyId: primary.keyId,
            kind: 'device',
            principalId: 'user:user-1',
            deviceId: 'rnr_PRIMARY',
            signingPublicKey: primary.publicKey,
            approvedAt: '2026-10-31T00:00:00.000Z',
          },
          {
            senderKeyId: device.keyId,
            kind: 'device',
            principalId: 'user:user-1',
            deviceId: 'rnr_OTHER',
            signingPublicKey: device.publicKey,
            encryptionKeyId: encryption.keyId,
            encryptionPublicKey: encryption.publicKey,
            approvedAt: '2026-10-31T00:00:00.000Z',
          },
        ],
      },
      primary
    )
    const pairing = (runtimeNodeRefId: string): PiDevicePairing => ({
      runtimeNodeId: 'node-1',
      runtimeNodeRefId,
      assertionIssuer: 'https://runtime-nodes.adea.invalid/node',
      keyId: 'key-1',
      controlPlaneWorkspaceId: CP_WORKSPACE,
      relay: {
        principalId: 'user:user-1',
        primaryDeviceId: 'rnr_PRIMARY',
        primarySigningPublicKey: primary.publicKey,
      },
    })
    const keyringStatePath = join(directory, 'ws.keyring.json')
    writeFileSync(
      `${keyringStatePath}.content-keys.json`,
      JSON.stringify({
        ckv: 3,
        rotatedAt: '2026-10-31T00:00:00.000Z',
        revokedKeyIds: [],
        wrapped: {},
      })
    )
    const own = await syncContentKeys({
      cloudOrigin: 'https://octy.ink',
      workspaceId: ADEA_WORKSPACE,
      pairing: pairing('rnr_PRIMARY'),
      identity: primaryIdentity,
      recipientKeyId: primary.keyId,
      keyringStatePath,
      headers: () => ({}),
      // It reads its wraps like every device; none were made for the versions it derived alone.
      fetchImpl: (async () => Response.json({ wraps: [] })) as unknown as typeof fetch,
    })()
    expect(own.map((key) => key.ckv)).toEqual([3, 2, 1])

    const wrap = (ckv: number, signer = primary) =>
      wrapContentKey({
        contentKey: derivedContentKey(primaryIdentity, CP_WORKSPACE, ckv),
        keyring: { ...keyring, primarySigningKeyId: signer.keyId },
        recipientKeyId: device.keyId,
        primary: signer,
        now: new Date('2026-10-31T00:00:00.000Z'),
      })
    const forger = await generateRelaySigningKeyPair('device')
    const wraps = [await wrap(1), await wrap(2), await wrap(3, forger)]
    const urls: string[] = []
    let served: unknown = { wraps }
    const otherInput = {
      cloudOrigin: 'https://octy.ink',
      workspaceId: ADEA_WORKSPACE,
      pairing: pairing('rnr_OTHER'),
      identity: deviceIdentity,
      recipientKeyId: device.keyId,
      keyringStatePath: join(directory, 'none.json'),
      headers: () => ({ authorization: 'Desktop token' }),
      wrapsPath: piSyncWrapsPath(join(directory, 'other-data'), CP_WORKSPACE),
      fetchImpl: (async (url: string) => {
        urls.push(url)
        return served === undefined
          ? json({ code: 'RELAY_DEVICE_REVOKED' }, 403)
          : Response.json(served)
      }) as unknown as typeof fetch,
    }
    const other = await syncContentKeys(otherInput)()
    expect(urls).toEqual([
      `https://octy.ink/api/v1/workspaces/${ADEA_WORKSPACE}/relay/content-keys/${device.keyId}`,
    ])
    // The forged version 3 is skipped; the others match what the primary derives.
    expect(other.map((key) => key.ckv)).toEqual([2, 1])
    // Each version carries the revision its wrap was made at: a former manager's rewraps and
    // checkpoints count only under versions placed before it stopped managing.
    expect(other.map((key) => key.existedAtRevision)).toEqual([keyring.revision, keyring.revision])

    // The device keeps the verified wraps as served, owner-only: sealed to it, never a raw key.
    const keptFile = otherInput.wrapsPath
    expect(statSync(keptFile).mode & 0o777).toBe(0o600)
    const keptText = readFileSync(keptFile, 'utf8')
    expect((JSON.parse(keptText) as { wraps: unknown[] }).wraps).toEqual([wraps[0], wraps[1]])
    for (const ckv of [1, 2]) {
      const { raw } = derivedContentKey(primaryIdentity, CP_WORKSPACE, ckv)
      expect(keptText).not.toContain(Buffer.from(raw).toString('base64url'))
      expect(keptText).not.toContain(Buffer.from(raw).toString('base64'))
      expect(keptText).not.toContain(Buffer.from(raw).toString('hex'))
    }
    // Revoked, the relay serves nothing: the fresh read fails, the kept versions still open.
    served = undefined
    expect(await syncContentKeys(otherInput)().catch((error: Error) => error.message)).toBe(
      'SYNC_CONTENT_KEYS_UNAVAILABLE'
    )
    const kept = await keptSyncContentKeys(otherInput)!()
    expect(kept.map((key) => key.ckv)).toEqual([2, 1])
    expect(kept.map((key) => key.existedAtRevision)).toEqual([keyring.revision, keyring.revision])
    // A cut-off answer is not "no wraps": it fails, and nothing is sealed under an older version.
    served = { error: 'upstream' }
    expect(await syncContentKeys(otherInput)().catch((error: Error) => error.message)).toBe(
      'SYNC_CONTENT_KEYS_UNAVAILABLE'
    )
    // The relay serves only its newest versions. A damaged file is set aside, not written over, as
    // it may hold the only copy of an older one.
    served = { wraps: [wraps[1]] }
    writeFileSync(keptFile, keptText.slice(0, -2))
    expect((await syncContentKeys(otherInput)()).map((key) => key.ckv)).toEqual([2])
    const aside = readdirSync(dirname(keptFile)).filter((name) => name.includes('.corrupt-'))
    expect(aside).toHaveLength(1)
    expect(readFileSync(join(dirname(keptFile), aside[0]!), 'utf8')).toBe(keptText.slice(0, -2))
    expect((await keptSyncContentKeys(otherInput)!()).map((key) => key.ckv)).toEqual([2])
    // One that cannot be read (here a link loop) is left alone; the keys still open.
    rmSync(keptFile)
    symlinkSync(keptFile, keptFile)
    expect((await syncContentKeys(otherInput)()).map((key) => key.ckv)).toEqual([2])
    expect(lstatSync(keptFile).isSymbolicLink()).toBe(true)
    // The genesis device keeps wraps too (another manager may make the next version), and still
    // derives the versions from before managers that no wrap holds.
    const genesisKept = keptSyncContentKeys({
      ...otherInput,
      pairing: pairing('rnr_PRIMARY'),
      identity: primaryIdentity,
      recipientKeyId: primary.keyId,
      keyringStatePath,
      wrapsPath: piSyncWrapsPath(join(directory, 'genesis-data'), CP_WORKSPACE),
    })
    expect((await genesisKept!()).map((key) => key.ckv)).toEqual([3, 2, 1])
    // No wrap places a version the genesis device derived alone.
    expect(own.map((key) => key.existedAtRevision)).toEqual([undefined, undefined, undefined])
  })

  test('log codes never carry a message', () => {
    expect(codeOf(new DeviceSyncError('SYNC_BLOB_INVALID'))).toBe('SYNC_BLOB_INVALID')
    expect(codeOf(Object.assign(new Error('/Users/me/secret.txt'), { code: 'ENOENT' }))).toBe(
      'SYNC_FS_ENOENT'
    )
    expect(codeOf(new Error('open /Users/me/secret.txt failed'))).toBe('SYNC_FAILED')
  })
})

describe('desktop session history and artifacts', () => {
  const SESSION_ID = `pi-lead:dispatch_${'a1'.repeat(16)}`
  const event = (
    seq: number,
    at: number,
    kind: string,
    payload: unknown,
    classification = 'workspace_private'
  ) =>
    ({
      schemaVersion: 1,
      eventId: `evt_${String(seq).padStart(26, '0')}`,
      runtimeSessionId: SESSION_ID,
      generation: 1,
      seq: String(seq),
      occurredAt: new Date(at).toISOString(),
      receivedAt: new Date(at).toISOString(),
      source: 'native',
      sourceEventId: `src-${seq}`,
      confidence: 'authoritative',
      classification,
      kind,
      payload,
    }) as unknown as RuntimeEvent

  /** A Pi host's sessions held in memory, paged like the host pages them. */
  function fakeHost(startedAt: number) {
    const session = {
      runtimeSessionId: SESSION_ID,
      role: 'lead' as const,
      dispatchId: `dispatch_${'a1'.repeat(16)}`,
      intentId: '0d9c4f5e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
      executionId: 'exe_01JABCDEF0123456789ABCDEFG',
      attemptId: 'att_01JABCDEF0123456789ABCDEFG',
      state: 'running',
      startedAt: new Date(startedAt).toISOString(),
      updatedAt: new Date(startedAt).toISOString(),
    }
    const events: RuntimeEvent[] = []
    const host = {
      session,
      events,
      available: true,
      reads: 0,
      source: {
        sessions: async () => {
          if (!host.available) throw new Error('host down')
          return [piSyncSession({ ...session })]
        },
        events: async (_id: string, afterSeq: number) => {
          host.reads += 1
          const page = events.filter((entry) => Number(entry.seq) > afterSeq).slice(0, 256)
          return { events: page, complete: page.length === 0 }
        },
      },
    }
    return host
  }

  async function setup(extraSources: readonly PiSyncSessionSource[] = []) {
    const directory = mkdtempSync(join(tmpdir(), 'pi-publish-'))
    const artifactsRoot = join(directory, 'Artifacts')
    let host: ReturnType<typeof fakeHost> | undefined
    const logs: string[] = []
    const publisher = createPiSyncPublisher({
      statePath: join(directory, 'published.json'),
      sessions: [
        {
          sessions: () => host!.source.sessions(),
          events: (id, after) => host!.source.events(id, after),
        },
        ...extraSources,
      ],
      artifactsRoot,
      now: () => new Date(w.clock.ms),
      log: (code) => logs.push(code),
    })
    const w = await world({ a: { publisher } })
    host = fakeHost(w.clock.ms)
    const browser = () => createSyncedLibrary(w.rawB())
    const artifact = (path: string, bytes: string | Uint8Array) => {
      mkdirSync(join(artifactsRoot, ...path.split('/').slice(0, -1)), { recursive: true })
      writeFileSync(join(artifactsRoot, ...path.split('/')), bytes)
    }
    return { w, host, artifactsRoot, artifact, browser, logs, publisher }
  }

  const kinds = (snapshot: { items: readonly { kind: string; name: string; folder?: string }[] }) =>
    snapshot.items.map((item) => `${item.kind}:${item.folder ? `${item.folder}/` : ''}${item.name}`)

  test('with every machine stopped, a browser opens a session history and an artifact', async () => {
    const { w, host, artifact, browser, logs } = await setup()
    const t0 = w.clock.ms
    host.events.push(
      event(1, t0, 'turn.user_input', { text: 'Plan the release secret-prompt-41' }),
      event(2, t0 + 1_000, 'turn.assistant_delta', { text: 'Pla' }),
      event(3, t0 + 2_000, 'turn.assistant_message', { text: 'Here is the plan secret-answer-77' }),
      event(4, t0 + 3_000, 'tool.completed', { token: 'secret-local-9' }, 'restricted_local'),
      event(5, t0 + 4_000, 'session.completed', {})
    )
    host.session.state = 'completed'
    artifact('Release plan.md', '# Release plan\nsecret-artifact-13\n')
    w.a.write('notes.md', 'folder file')
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(logs).toEqual([])
    w.a.engine.stop()

    const library = browser()
    const snapshot = await library.refresh()
    const day = new Date(t0).toISOString().slice(0, 10)
    expect(kinds(snapshot).toSorted()).toEqual(
      [
        'artifacts:Release plan.md',
        'files:notes.md',
        `sessions:Octy lead ${day} ${new Date(t0).toISOString().slice(11, 16).replace(':', '')}Z a1a1a1/part 001.json`,
      ].toSorted()
    )
    const segment = snapshot.items.find((item) => item.kind === 'sessions')!
    const opened = await library.open(segment)
    expect(opened.kind).toBe('text')
    const text = opened.kind === 'text' ? opened.text : ''
    const parsed = JSON.parse(text) as {
      format: string
      part: number
      session: { runtimeSessionId: string }
      events: { seq: string; kind: string }[]
    }
    expect(parsed.format).toBe('adea-session-history-v1')
    expect(parsed.session.runtimeSessionId).toBe(SESSION_ID)
    // Transient deltas and private bodies never leave the machine; the history keeps the rest.
    expect(parsed.events.map((entry) => entry.seq)).toEqual(['1', '3', '5'])
    expect(text).toContain('secret-answer-77')
    expect(text).not.toContain('secret-local-9')
    const plan = snapshot.items.find((item) => item.kind === 'artifacts')!
    expect(plan.contentType).toBe('text/markdown')
    expect(await library.open(plan)).toEqual({
      kind: 'text',
      text: '# Release plan\nsecret-artifact-13\n',
      truncated: false,
    })

    // Adea and the object store saw ciphertext only: no session id, title, path or byte.
    const wire = w.server.requests.map((entry) => `${entry.url}\n${entry.body}`).join('\n')
    for (const secret of [
      'secret-prompt-41',
      'secret-answer-77',
      'secret-artifact-13',
      'secret-local-9',
      SESSION_ID,
      'dispatch_a1a1',
      'Octy lead',
      'Release plan',
      'adea-session-history',
    ])
      expect(wire).not.toContain(secret)
  })

  test('a running session sends closed segments only, splits at 1 MiB, and ends once', async () => {
    const { w, host, browser } = await setup()
    const t0 = w.clock.ms
    host.events.push(
      event(1, t0, 'turn.user_input', { text: 'first' }),
      event(2, t0 + 10_000, 'turn.assistant_message', { text: 'second' })
    )
    // The open tail is younger than five minutes: nothing is sent yet.
    await w.a.sync()
    expect((await browser().refresh()).items).toEqual([])

    // Five minutes on, the tail closes as part 1.
    w.clock.ms += 5 * 60_000
    await w.a.sync()
    let items = (await browser().refresh()).items.filter((item) => item.kind === 'sessions')
    expect(items.map((item) => item.name)).toEqual(['part 001.json'])

    // Twenty events of 60 KB each are more than 1 MiB: they close in two parts when it ends.
    const big = 'x'.repeat(60_000)
    for (let index = 0; index < 20; index += 1)
      host.events.push(event(3 + index, w.clock.ms + index, 'turn.assistant_message', { big }))
    host.events.push(event(23, w.clock.ms + 30, 'session.completed', {}))
    host.session.state = 'completed'
    await w.a.sync()
    const library = browser()
    items = (await library.refresh()).items.filter((item) => item.kind === 'sessions')
    expect(items.map((item) => item.name).toSorted()).toEqual([
      'part 001.json',
      'part 002.json',
      'part 003.json',
    ])
    const seqs: string[] = []
    for (const item of items.toSorted((left, right) => left.name.localeCompare(right.name))) {
      expect(item.size).toBeLessThanOrEqual(1024 * 1024)
      const opened = await library.open(item)
      const text = opened.kind === 'text' && !opened.truncated ? opened.text : ''
      if (text)
        seqs.push(...(JSON.parse(text) as { events: { seq: string }[] }).events.map((e) => e.seq))
    }
    // Part 2 and 3 previews are cut at 256 KiB, so check the parts that open whole plus the sizes.
    expect(seqs.slice(0, 2)).toEqual(['1', '2'])

    // An ended session is read no more and nothing is sent again.
    const entries = w.server.log.length
    const reads = host.reads
    await w.a.sync()
    await w.a.sync()
    expect(w.server.log.length).toBe(entries)
    expect(host.reads).toBe(reads)
  })

  test('artifacts are sent once per content, a change is a new artifact, a removal removes nothing', async () => {
    const { w, artifact, artifactsRoot, browser } = await setup()
    artifact('report.txt', 'v1')
    artifact('copy/report.txt', 'v1')
    await w.a.sync()
    let names = kinds(await browser().refresh())
    // The same bytes under two names are one artifact.
    expect(names.filter((name) => name.startsWith('artifacts:'))).toHaveLength(1)
    artifact('report.txt', 'v2')
    await w.a.sync()
    names = kinds(await browser().refresh())
    expect(names.filter((name) => name.startsWith('artifacts:'))).toHaveLength(2)
    rmSync(join(artifactsRoot, 'report.txt'))
    rmSync(join(artifactsRoot, 'copy'), { recursive: true })
    const entries = w.server.log.length
    await w.a.sync()
    expect(w.server.log.length).toBe(entries)
    expect(kinds(await browser().refresh()).filter((n) => n.startsWith('artifacts:'))).toHaveLength(
      2
    )
  })

  test('a crash after a send never writes the segment twice', async () => {
    const { w, host } = await setup()
    const t0 = w.clock.ms
    host.events.push(event(1, t0, 'turn.user_input', { text: 'once' }))
    host.events.push(event(2, t0 + 1, 'session.completed', {}))
    host.session.state = 'completed'
    // A publisher that dies right after its put landed, before it recorded the send.
    const directory = mkdtempSync(join(tmpdir(), 'pi-publish-crash-'))
    const statePath = join(directory, 'published.json')
    const sessions = {
      sessions: () => host.source.sessions(),
      events: (id: string, after: number) => host.source.events(id, after),
    }
    const crashing = createPiSyncPublisher({
      statePath,
      sessions,
      now: () => new Date(w.clock.ms),
      log: () => {},
    })
    const raw = w.rawA()
    await raw.pull(0)
    await expect(
      crashing.publish({
        putObject: async (...args) => {
          await raw.putObject(...args)
          throw new Error('SYNC_CRASHED')
        },
      })
    ).resolves.toBe(false)
    const puts = () => w.server.log.length
    expect(puts()).toBe(1)
    // The restarted publisher sees its entry come back and records the send without a new one.
    const restarted = createPiSyncPublisher({
      statePath,
      sessions,
      now: () => new Date(w.clock.ms),
    })
    restarted.observe((await raw.pull(0)).entries)
    await restarted.publish(raw)
    expect(puts()).toBe(1)
    // Had the entry never come back, the same item would be sent again, never a second item.
    const lost = mkdtempSync(join(tmpdir(), 'pi-publish-lost-'))
    const lostPath = join(lost, 'published.json')
    const failing = createPiSyncPublisher({
      statePath: lostPath,
      sessions,
      now: () => new Date(w.clock.ms),
      log: () => {},
    })
    const tried: string[] = []
    await failing.publish({
      putObject: async (_namespace, itemId) => {
        tried.push(itemId)
        throw new Error('SYNC_OFFLINE')
      },
    })
    await failing.publish({
      putObject: async (_namespace, itemId) => {
        tried.push(itemId)
        return { entryId: 'sen_x' }
      },
    })
    expect(tried).toHaveLength(2)
    expect(tried[0]).toBe(tried[1])
  })

  test('a stopped Pi host sends no history, says so with a code, and the folder still syncs', async () => {
    const { w, host, logs } = await setup()
    host.available = false
    w.a.write('notes.md', 'still syncing')
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(logs).toEqual(['SYNC_SESSIONS_UNAVAILABLE'])
    expect(kinds(await createSyncedLibrary(w.rawB()).refresh())).toEqual(['files:notes.md'])
  })

  test('harness sessions join the history: per generation, redacted, only this workspace', async () => {
    const HARNESS_SESSION = '7a7a7a7a-1111-4222-8333-444455556666'
    const run = (
      generation: number,
      state: string,
      workspaceId = ADEA_WORKSPACE,
      id = HARNESS_SESSION
    ) =>
      ({
        id: `run-${id}-${generation}`,
        scope: { accountId: 'acct-1', workspaceId, runtimeNodeId: 'node-1' },
        runtimeSessionId: id,
        installationId: 'installation-1',
        agentProfile: {
          id: 'claude-code',
          version: 1,
          displayName: 'Claude Code',
          capabilityPolicyVersion: 1,
        },
        state,
        generation,
        startedAt: '2026-10-31T09:30:00.000Z',
        version: 1,
      }) as unknown as HarnessRun
    const at = Date.parse('2026-10-31T09:30:00.000Z')
    const harnessEvent = (
      id: string,
      generation: number,
      seq: number,
      kind: string,
      payload: unknown,
      classification = 'workspace_private'
    ) =>
      ({
        ...event(seq, at + seq * 1000, kind, payload, classification),
        runtimeSessionId: id,
        generation,
      }) as RuntimeEvent
    const OTHER = '9b9b9b9b-1111-4222-8333-444455556666'
    const log: RuntimeEvent[] = [
      harnessEvent(HARNESS_SESSION, 1, 1, 'turn.user_input', {
        text: 'fix the build harness-prompt-5',
      }),
      harnessEvent(HARNESS_SESSION, 1, 2, 'turn.assistant_delta', { text: 'Fi' }),
      harnessEvent(HARNESS_SESSION, 1, 3, 'turn.assistant_message', {
        text: 'Done with key sk-live_abcdefgh1234 in /Users/andrew/project harness-answer-6',
      }),
      harnessEvent(
        HARNESS_SESSION,
        1,
        4,
        'tool.completed',
        { out: 'harness-private-7' },
        'restricted_local'
      ),
      // A resumed generation restarts its seqs, and its oldest event was already dropped.
      harnessEvent(HARNESS_SESSION, 2, 2, 'turn.user_input', { text: 'resumed harness-resume-8' }),
      harnessEvent(OTHER, 1, 1, 'turn.user_input', { text: 'other-workspace-9' }),
    ]
    const runs = [
      run(1, 'completed'),
      run(2, 'cancelled'),
      run(1, 'completed', '00000000-0000-4000-8000-0000000000ff', OTHER),
    ]
    const harness = {
      history: { list: () => runs },
      events: {
        read: (
          id: string,
          options: { fromSequence?: string; limit?: number; generation?: number } = {}
        ) =>
          log
            .filter(
              (entry) =>
                entry.runtimeSessionId === id &&
                (options.generation === undefined || entry.generation === options.generation) &&
                Number(entry.seq) >= Number(options.fromSequence ?? '0')
            )
            .slice(0, options.limit ?? 100),
      },
    }
    const { w, host, browser, logs } = await setup([
      harnessSyncSessions({ workspaceId: ADEA_WORKSPACE, harness: () => harness }),
    ])
    host.session.state = 'completed'
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(logs).toEqual([])
    w.a.engine.stop()

    const library = browser()
    const items = (await library.refresh()).items.filter((item) => item.kind === 'sessions')
    expect(items.map((item) => `${item.folder}/${item.name}`).toSorted()).toEqual([
      'Claude Code 2026-10-31 0930Z 556666/part 001.json',
      'Claude Code 2026-10-31 0930Z 556666/part 001.json',
    ])
    const texts: string[] = []
    for (const item of items) {
      const opened = await library.open(item)
      texts.push(opened.kind === 'text' ? opened.text : '')
    }
    const segments = texts.map(
      (text) =>
        JSON.parse(text) as {
          session: { generation: number; harness: string }
          events: { seq: string }[]
        }
    )
    expect(
      segments
        .map(
          (segment) => `${segment.session.generation}:${segment.events.map((e) => e.seq).join(',')}`
        )
        .toSorted()
    ).toEqual(['1:1,3', '2:2'])
    const all = texts.join('\n')
    expect(all).toContain('harness-answer-6')
    expect(all).toContain('harness-resume-8')
    // The transcript projection redacts secrets and home paths; private bodies never leave.
    expect(all).not.toContain('sk-live_abcdefgh1234')
    expect(all).not.toContain('/Users/andrew')
    expect(all).not.toContain('harness-private-7')
    // Another workspace's run is never read.
    expect(all).not.toContain('other-workspace-9')
    const wire = w.server.requests.map((entry) => `${entry.url}\n${entry.body}`).join('\n')
    for (const secret of ['harness-prompt-5', 'harness-answer-6', 'Claude Code', HARNESS_SESSION])
      expect(wire).not.toContain(secret)

    // Both generations ended: a second round reads and sends nothing.
    const entries = w.server.log.length
    await w.a.engine.syncOnce()
    expect(w.server.log.length).toBe(entries)
  })
})

describe('primary rewrap on a content key rotation', () => {
  test('rewraps every live version, browser writes included; an old-key device reads nothing new', async () => {
    const heads = join(mkdtempSync(join(tmpdir(), 'pi-sync-heads-')), 'heads.json')
    const w = await world({ a: { rewrapper: createPiSyncRewrapper({ statePath: heads }) } })
    w.a.write('one.txt', 'canary-rewrap-one')
    await w.a.sync()
    w.b.write('b.txt', 'canary-rewrap-b')
    await w.b.sync()
    // A browser session writes items in the other namespaces; only the log knows them.
    const browser = w.rawB()
    const artifact = newSyncItemId()
    const session = newSyncItemId()
    await browser.putObject('artifacts', artifact, new TextEncoder().encode('canary-artifact'), {
      path: 'report.md',
    })
    await browser.putObject('sessions', session, new TextEncoder().encode('canary-session'), {
      path: 'Octy lead/part 001.json',
    })
    await w.a.sync()
    expect(w.server.log.every((entry) => entry.ckv === 1)).toBe(true)
    const before = w.raw('a', () => [w.ck1]).fold((await w.raw('a', () => [w.ck1]).pull(0)).entries)
    const newestOnly = w.raw('b', () => [w.ck2])
    // Before the rewrap nothing opens without the old version.
    for (const state of before.values())
      expect(codeOf(await newestOnly.getObject(state.current!).catch((error) => error))).toBe(
        'SYNC_KEY_UNAVAILABLE'
      )

    // The primary rotates (B is revoked and never receives ck 2), then writes on.
    w.a.held.keys = [w.ck2, w.ck1]
    w.a.write('two.txt', 'canary-rewrap-two')
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    const current = w.raw('a', () => [w.ck2, w.ck1])
    const entries = (await current.pull(0)).entries
    const rewraps = entries.filter((entry) => entry.kind === 'rewrap')
    expect(rewraps.map((entry) => entry.itemId).toSorted()).toEqual([...before.keys()].toSorted())
    expect(rewraps.every((entry) => entry.authorKeyId === w.a.key.keyId)).toBe(true)
    const length = w.server.log.length
    expect(w.server.log.slice(-rewraps.length).every((entry) => entry.ckv === 2)).toBe(true)

    // A device holding the newest key opens every live object, whoever wrote it.
    const after = current.fold(entries)
    expect(after.size).toBe(5)
    const opened = new Map<string, string>()
    for (const [itemId, state] of after) {
      expect(state.current!.dataKey.ckv).toBe(2)
      opened.set(itemId, new TextDecoder().decode(await newestOnly.getObject(state.current!)))
    }
    expect(opened.get(artifact)).toBe('canary-artifact')
    expect(opened.get(session)).toBe('canary-session')
    expect([...opened.values()].toSorted()).toEqual([
      'canary-artifact',
      'canary-rewrap-b',
      'canary-rewrap-one',
      'canary-rewrap-two',
      'canary-session',
    ])

    // The old-key device stops at the first entry under ck 2: no new write, no new data key.
    const old = await w.raw('b', () => [w.ck1]).pull(0)
    expect(old.waitingForKey).toBe(true)
    expect(old.entries.some((entry) => entry.kind === 'rewrap')).toBe(false)
    expect(old.entries.map((entry) => entry.entryId)).not.toContain(
      entries.find((entry) => entry.kind === 'put' && entry.path === 'two.txt')!.entryId
    )
    expect(await w.b.sync()).toEqual({ status: 'waiting_for_key' })
    expect(w.b.exists('two.txt')).toBe(false)

    // Once B holds ck 2 its folder follows, and its heads carry the rewrapped data keys.
    w.b.held.keys = [w.ck2, w.ck1]
    expect(await w.b.sync()).toEqual({ status: 'synced' })
    expect(w.b.read('two.txt')).toBe('canary-rewrap-two')
    for (const item of Object.values(readPiSyncState(w.b.statePath).items))
      for (const head of item.heads) if (head.kind === 'put') expect(head.dataKey.ckv).toBe(2)

    // Nothing is rewrapped twice, and the primary's view keeps no path or content.
    await w.a.sync()
    expect(w.server.log.length).toBe(length)
    const view = readFileSync(heads, 'utf8')
    expect(view).not.toContain('.txt')
    expect(view).not.toContain('canary')
    expect(view).not.toContain('report.md')
  })

  test('a damaged view is set aside and read from the log again; one failing item holds back no other', async () => {
    const w = await world()
    const browser = w.rawB()
    const items = [newSyncItemId(), newSyncItemId(), newSyncItemId()]
    for (const item of items)
      await browser.putObject('artifacts', item, new Uint8Array([1]), { path: `${item}.md` })
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-heads-'))
    const statePath = join(directory, 'heads.json')
    writeFileSync(statePath, '{"version":1,"cursor":2,"items":{"sit')
    const codes: string[] = []
    const rewrapper = createPiSyncRewrapper({ statePath, log: (code) => codes.push(code) })
    const primary = w.raw('a', () => [w.ck2, w.ck1])
    let refusals = 0
    const first = {
      ...primary,
      rewrap: async (...args: Parameters<typeof primary.rewrap>) => {
        if (args[1] === items[0]) {
          refusals += 1
          throw new Error('SYNC_KEY_UNAVAILABLE')
        }
        return primary.rewrap(...args)
      },
    }
    expect(await rewrapper.rewrap(first)).toBe(true)
    const rewrapped = async () =>
      (await primary.pull(0)).entries
        .filter((entry) => entry.kind === 'rewrap')
        .map((entry) => entry.itemId)
        .toSorted()
    expect(await rewrapped()).toEqual(items.slice(1).toSorted())
    expect(refusals).toBe(1)
    expect(codes).toEqual(['SYNC_VIEW_SET_ASIDE', 'SYNC_KEY_UNAVAILABLE'])
    expect(readdirSync(directory).filter((name) => name.includes('.corrupt-'))).toHaveLength(1)
    // It is tried again in the next round.
    expect(await rewrapper.rewrap(primary)).toBe(true)
    expect(await rewrapped()).toEqual(items.toSorted())
  })

  test('a primary that starts on an existing log catches its view up and rewraps only live versions', async () => {
    const w = await world()
    const browser = w.rawB()
    for (let index = 0; index < 3; index += 1)
      await browser.putObject('artifacts', newSyncItemId(), new Uint8Array([index]), {
        path: `report-${index}.md`,
      })
    const replaced = newSyncItemId()
    const first = await browser.putObject('files', replaced, new Uint8Array([7]), { path: 'r.txt' })
    await browser.putObject('files', replaced, new Uint8Array([8]), {
      path: 'r.txt',
      parents: [first.entryId],
    })
    const deleted = newSyncItemId()
    const gone = await browser.putObject('files', deleted, new Uint8Array([9]), { path: 'd.txt' })
    await browser.deleteItem('files', deleted, { parents: [gone.entryId] })

    const rewrapper = createPiSyncRewrapper({
      statePath: join(mkdtempSync(join(tmpdir(), 'pi-sync-heads-')), 'heads.json'),
    })
    const primary = w.raw('a', () => [w.ck2, w.ck1])
    // The engine's pull ran ahead of the view: the view reads the log itself to catch up.
    rewrapper.observe([], 7, 7)
    expect(await rewrapper.rewrap(primary)).toBe(true)
    const rewraps = (await primary.pull(0)).entries.filter((entry) => entry.kind === 'rewrap')
    // Three artifacts and the replacing version; never the replaced or the deleted item's object.
    expect(rewraps).toHaveLength(4)
    expect(rewraps.map((entry) => entry.objectId)).not.toContain(first.objectId)
    expect(rewraps.map((entry) => entry.objectId)).not.toContain(gone.objectId)
    expect(await rewrapper.rewrap(primary)).toBe(false)
    expect((await primary.pull(0)).entries.filter((entry) => entry.kind === 'rewrap')).toHaveLength(
      4
    )
  })
})

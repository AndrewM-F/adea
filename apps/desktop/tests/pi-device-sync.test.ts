// The desktop synced folder (adea-ai/adea#1866): two devices sharing one in-memory sync route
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
  symlinkSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  verifySyncRequest,
  type SyncHlc,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync, DeviceSyncRequestError } from '@adea-ai/api-client/device-sync'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { primaryContentKey } from '../shell/src/pi-device/relay-content-keys'
import { syncContentKeys } from '../shell/src/pi-device/sync/content-keys'
import { codeOf, createPiSyncEngine, PI_SYNC_HISTORY_MS } from '../shell/src/pi-device/sync/engine'
import {
  conflictPath,
  PiSyncPathError,
  resolveInRoot,
  syncPathSegments,
} from '../shell/src/pi-device/sync/paths'
import { readPiSyncState, writePiSyncState } from '../shell/src/pi-device/sync/state'

const ADEA_WORKSPACE = '6f1c2a3e-1b2c-4d5e-8f90-0a1b2c3d4e5f'
const CP_WORKSPACE = 'wsp_01JABCDEF0123456789ABCDEFG'
const route = `/api/v1/workspaces/${ADEA_WORKSPACE}/sync/`
const DAY_MS = 24 * 60 * 60_000

const json = (body: unknown, status = 200) => Response.json(body, { status })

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

async function world() {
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
      fetch: server.fetch,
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

  test('a device Adea does not know asks the primary device once and shows the fingerprint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-approval-'))
    const clock = { ms: Date.parse('2026-10-31T00:00:00.000Z') }
    const asked: string[] = []
    let known = false
    let answer: { fingerprint: string; expiresAt: string } | 'primary' | 'refused' = {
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
      const until = async (done: () => boolean) => {
        for (let waited = 0; !done() && waited < 3_000; waited += 20) await Bun.sleep(20)
      }
      await until(() => existsSync(join(w.directory, 'watched.json')))
      w.a.write('watched.txt', 'seen by the watcher')
      await until(() => w.server.log.length === 1)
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
    const readDirectory = filesystem.readdirSync
    const w = await world()
    w.a.write('root.txt', 'root before')
    w.a.write('nested/keep.txt', 'nested before')
    await w.a.sync()
    const previous = readPiSyncState(w.a.statePath)
    w.a.write('root.txt', 'root after')
    w.a.write('nested/keep.txt', 'nested after')
    const refusedDirectory = filesystem.realpathSync(join(w.a.root, 'nested'))
    let refuse = true
    mock.module('node:fs', () => ({
      ...filesystem,
      readdirSync: (...args: Parameters<typeof readDirectory>) => {
        if (refuse && String(args[0]) === refusedDirectory)
          throw Object.assign(new Error('private path'), { code: 'EACCES' })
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
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 3_000
      while (!done() && Date.now() < deadline) await Bun.sleep(20)
      expect(done()).toBe(true)
    }
    try {
      engine.start()
      await until(() => engine.status().state === 'synced')
      expect(logs).toContain('SYNC_RECONCILE_UNAVAILABLE')
      w.a.write('native.txt', 'still observed')
      nativeEvent('rename', 'native.txt')
      await until(() => w.server.log.length === 1)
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
      const timer = setTimeout(() => child.kill('SIGKILL'), 8_000)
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
      log: () => undefined,
    })
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 3_000
      while (!done() && Date.now() < deadline) await Bun.sleep(20)
      expect(done()).toBe(true)
    }
    try {
      engine.start()
      await until(() => engine.status().state === 'synced')
      w.a.write('late.txt', 'already reconciled')
      await until(() => w.server.log.length === 1 && engine.status().state === 'synced')
      await Bun.sleep(1_300)
      const requests = w.server.requests.length
      // Deliver the real callback seam late, after metadata already caused the sync.
      nativeEvent('change', 'late.txt')
      await Bun.sleep(100)
      expect(w.server.requests).toHaveLength(requests)
      await Bun.sleep(1_100)
      expect(w.server.requests).toHaveLength(requests)
      // A hint for a genuinely new write still converges within the unchanged deadline.
      w.a.write('new.txt', 'not yet reconciled')
      nativeEvent('rename', 'new.txt')
      await until(() => w.server.log.length === 2 && engine.status().state === 'synced')
      engine.stop()
      const stoppedRequests = w.server.requests.length
      nativeEvent('change', 'new.txt')
      await Bun.sleep(100)
      expect(w.server.requests).toHaveLength(stoppedRequests)
    } finally {
      engine.stop()
    }
  }, 10_000)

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
        watch: nativeWatch,
        log: () => undefined,
      })
      const until = async (done: () => boolean) => {
        const deadline = Date.now() + 3_000
        while (!done() && Date.now() < deadline) await Bun.sleep(20)
        expect(done()).toBe(true)
      }
      try {
        engine.start()
        await until(() => engine.status().state === 'synced')
        w.a.write('nested/reconciled.txt', 'native watcher never reports this')
        await until(() => w.server.log.length === 1)
        await until(() => engine.status().state === 'synced')
        // Let the observer incorporate the write already handled by an in-flight round.
        await Bun.sleep(1_300)
        const requests = w.server.requests.length
        await Bun.sleep(1_300)
        expect(w.server.requests).toHaveLength(requests)
        engine.stop()
        w.a.write('after-stop.txt', 'must remain local')
        await Bun.sleep(1_300)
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
    const until = async (done: () => boolean) => {
      for (let waited = 0; !done() && waited < 3_000; waited += 20) await Bun.sleep(20)
      expect(done()).toBe(true)
    }
    try {
      engine.start()
      // State is saved before the initial round scans files; wait for full completion.
      await until(() => existsSync(statePath) && engine.status().state === 'synced')
      expect(w.server.log).toHaveLength(0)
      w.a.write('polled.txt', 'seen by the periodic fallback')
      await until(() => w.server.log.length === 1)
      // Stop cancels future scheduling, not a round already writing its state.
      // Capture and drain that round before asserting that later changes stay local.
      const draining = engine.syncOnce()
      engine.stop()
      await draining
      expect(await engine.syncOnce()).toEqual({ status: 'stopped' })
      w.a.write('after-stop.txt', 'must not sync')
      await Bun.sleep(intervalMs * 3)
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
    expect(seen).not.toContain('canary')
    expect(seen).not.toContain('7c21')
  })
})

describe('sync keys and codes', () => {
  test('a primary device derives its versions; another device opens only the pinned primary wraps', async () => {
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
    writeFileSync(`${keyringStatePath}.content-keys.json`, JSON.stringify({ ckv: 3 }))
    const own = await syncContentKeys({
      cloudOrigin: 'https://octy.ink',
      workspaceId: ADEA_WORKSPACE,
      pairing: pairing('rnr_PRIMARY'),
      identity: primaryIdentity,
      recipientKeyId: primary.keyId,
      keyringStatePath,
      headers: () => ({}),
    })()
    expect(own.map((key) => key.ckv)).toEqual([3, 2, 1])

    const wrap = (ckv: number, signer = primary) =>
      wrapContentKey({
        contentKey: primaryContentKey(primaryIdentity, CP_WORKSPACE, ckv),
        keyring: { ...keyring, primarySigningKeyId: signer.keyId },
        recipientKeyId: device.keyId,
        primary: signer,
        now: new Date('2026-10-31T00:00:00.000Z'),
      })
    const forger = await generateRelaySigningKeyPair('device')
    const wraps = [await wrap(1), await wrap(2), await wrap(3, forger)]
    const urls: string[] = []
    const other = await syncContentKeys({
      cloudOrigin: 'https://octy.ink',
      workspaceId: ADEA_WORKSPACE,
      pairing: pairing('rnr_OTHER'),
      identity: deviceIdentity,
      recipientKeyId: device.keyId,
      keyringStatePath: join(directory, 'none.json'),
      headers: () => ({ authorization: 'Desktop token' }),
      fetchImpl: (async (url: string) => {
        urls.push(url)
        return Response.json({ wraps })
      }) as unknown as typeof fetch,
    })()
    expect(urls).toEqual([
      `https://octy.ink/api/v1/workspaces/${ADEA_WORKSPACE}/relay/content-keys/${device.keyId}`,
    ])
    // The forged version 3 is skipped; the others match what the primary derives.
    expect(other.map((key) => key.ckv)).toEqual([2, 1])
  })

  test('log codes never carry a message', () => {
    expect(codeOf(new DeviceSyncError('SYNC_BLOB_INVALID'))).toBe('SYNC_BLOB_INVALID')
    expect(codeOf(Object.assign(new Error('/Users/me/secret.txt'), { code: 'ENOENT' }))).toBe(
      'SYNC_FS_ENOENT'
    )
    expect(codeOf(new Error('open /Users/me/secret.txt failed'))).toBe('SYNC_FAILED')
  })
})

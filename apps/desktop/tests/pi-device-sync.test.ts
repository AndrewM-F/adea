// The desktop's cloud sync (adea-ai/adea#1866), its session history and artifacts: devices sharing one
// in-memory sync route and object store send what is new, wait for a content key they lack, ask the
// server less often while nothing changes, and never hand it a name, a path or a byte of content.
import { describe, expect, spyOn, test } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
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
  MAX_SYNC_OBJECT_BYTES,
  newSyncItemId,
  SYNC_REQUEST_HEADER,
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
import { codeOf, createPiSyncEngine } from '../shell/src/pi-device/sync/engine'
import { readPiSyncState } from '../shell/src/pi-device/sync/state'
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
    const root = join(directory, name, 'Artifacts')
    const statePath = join(directory, name, 'state.json')
    const logs: string[] = []
    const held = { keys: [ck1] as readonly ContentKey[] }
    mkdirSync(join(directory, name))
    const publisher = createPiSyncPublisher({
      statePath: join(directory, name, 'published.json'),
      artifactsRoot: root,
      now,
      log: (code) => logs.push(code),
    })
    const engine = createPiSyncEngine({
      statePath,
      now,
      log: (code) => logs.push(code),
      publisher,
      client: (hlc) => client(key, () => held.keys, hlc),
      ...extra[name],
    })
    return {
      key,
      root,
      statePath,
      logs,
      held,
      engine,
      publisher,
      sync: () => engine.syncOnce(),
      /** Puts a file in this device's artifacts folder. */
      write(path: string, text: string) {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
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

/** An engine over a log that never moves, on a clock the test turns, with its timer kept short. */
function idleEngine(options: Partial<Parameters<typeof createPiSyncEngine>[0]> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-idle-'))
  const clock = { ms: Date.parse('2026-10-31T00:00:00.000Z') }
  const pulls: number[] = []
  const head = { seq: 0 }
  const engine = createPiSyncEngine({
    statePath: join(directory, 'state.json'),
    now: () => new Date(clock.ms),
    log: () => undefined,
    client: () =>
      ({
        clock: () => undefined,
        pull: async () => {
          pulls.push(clock.ms)
          return { entries: [], rejected: [], cursor: head.seq, waitingForKey: false }
        },
      }) as never,
    ...options,
  })
  return { engine, clock, pulls, head, directory }
}

describe('desktop cloud sync', () => {
  test('what a device sends another reads, and nothing is written to its folders', async () => {
    const w = await world()
    w.a.write('notes.md', 'from A')
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(await w.b.sync()).toEqual({ status: 'synced' })
    const library = createSyncedLibrary(w.rawB())
    const [item] = (await library.refresh()).items
    expect(item).toMatchObject({ kind: 'artifacts', name: 'notes.md' })
    expect(await library.open(item!)).toMatchObject({ kind: 'text', text: 'from A' })
    expect(readdirSync(w.b.root)).toEqual([])
    expect(w.b.engine.status()).toMatchObject({ state: 'synced' })
    expect(Date.parse(w.b.engine.status().lastSyncedAt ?? '')).toBeGreaterThan(0)
    w.a.engine.stop()
    expect(w.a.engine.status().state).toBe('stopped')
  })

  test('waits at an entry under a content key it lacks, sends nothing meanwhile, then resumes', async () => {
    const w = await world()
    w.a.held.keys = [w.ck2, w.ck1]
    w.a.write('new.md', 'under the new key')
    await w.a.sync()
    w.b.write('b.md', 'from B')
    expect(await w.b.sync()).toEqual({ status: 'waiting_for_key' })
    expect(w.server.log).toHaveLength(1)
    expect(readPiSyncState(w.b.statePath).cursor).toBe(0)
    w.b.held.keys = [w.ck2, w.ck1]
    expect(await w.b.sync()).toEqual({ status: 'synced' })
    expect(w.server.log).toHaveLength(2)
    expect(readPiSyncState(w.b.statePath).cursor).toBe(2)
  })

  test("the synced folder's state keeps its place in the log, and the folder is left alone", async () => {
    const w = await world()
    w.a.write('one.md', '1')
    await w.a.sync()
    // What an earlier version kept: the cursor, the clock and every file of the folder.
    const folder = join(w.directory, 'b', 'Synced')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'mine.txt'), 'mine')
    writeFileSync(
      w.b.statePath,
      JSON.stringify({
        version: 1,
        cursor: 1,
        hlc: { wallMs: w.clock.ms, counter: 3 },
        items: { sit_old: { path: 'mine.txt', heads: [] } },
        superseded: [{ objectId: 'sob_old' }],
      })
    )
    expect(await w.b.sync()).toEqual({ status: 'synced' })
    expect(w.server.log).toHaveLength(1)
    expect(readdirSync(folder)).toEqual(['mine.txt'])
    expect(readFileSync(join(folder, 'mine.txt'), 'utf8')).toBe('mine')
    // An earlier version still opens what is written now.
    expect(JSON.parse(readFileSync(w.b.statePath, 'utf8'))).toMatchObject({
      version: 1,
      cursor: 1,
      items: {},
      superseded: [],
    })
  })

  test('while nothing changes Adea is asked less and less often, down to every 15 minutes', async () => {
    const w = idleEngine({ intervalMs: 60_000 })
    const ticks: (() => void)[] = []
    const timer = spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void) => {
      ticks.push(run)
      return Number.MAX_SAFE_INTEGER as never
    }) as never)
    try {
      w.engine.start()
    } finally {
      timer.mockRestore()
    }
    /** One minute after another, as the engine's own timer runs. */
    const minutes = async (count: number) => {
      const before = w.pulls.length
      for (let at = 0; at < count; at += 1) {
        w.clock.ms += 60_000
        for (const tick of ticks) tick()
        do await Bun.sleep(0)
        while (w.engine.status().state === 'syncing')
      }
      return w.pulls.length - before
    }
    try {
      await until(() => w.engine.status().state === 'synced', 'the first round')
      expect(w.pulls).toHaveLength(1)
      // Then after 2, 4, 8 and 15 minutes.
      expect(await minutes(29)).toBe(4)
      // Eight idle hours: four pulls an hour, not sixty.
      expect(await minutes(8 * 60)).toBe(32)
      // Back at the app, it asks at once and is quick again for a while.
      w.clock.ms += 60_000
      w.engine.wake()
      await Bun.sleep(1)
      expect(await minutes(6)).toBe(2)
      // Another machine sent something: the next pulls come a minute apart while it goes on.
      w.head.seq = 5
      await minutes(15)
      w.head.seq = 6
      expect(await minutes(15)).toBeGreaterThan(1)
    } finally {
      w.engine.stop()
      rmSync(w.directory, { force: true, recursive: true })
    }
  })

  test('something new here is sent within a minute, however long the wait had grown', async () => {
    let due = false
    let published = 0
    const w = idleEngine({
      intervalMs: 20,
      publisher: {
        observe: async () => undefined,
        due: async () => due,
        publish: async () => {
          if (!due) return false
          due = false
          published += 1
          return true
        },
      },
    })
    try {
      w.engine.start()
      await until(() => w.pulls.length === 1, 'the first round')
      // The clock stands still, so no wait ever ends.
      await quietPeriod(80)
      expect(w.pulls).toHaveLength(1)
      due = true
      await until(() => published === 1, 'the send')
    } finally {
      w.engine.stop()
      rmSync(w.directory, { force: true, recursive: true })
    }
  })

  test('an item that keeps failing is not a reason to ask Adea every minute', async () => {
    let tries = 0
    const w = idleEngine({
      intervalMs: 10,
      publisher: {
        observe: async () => undefined,
        due: async () => true,
        publish: async () => {
          tries += 1
          return false
        },
      },
    })
    try {
      w.engine.start()
      await until(() => tries === 2, 'the try for what is due')
      await quietPeriod(100)
      expect(tries).toBe(2)
    } finally {
      w.engine.stop()
      rmSync(w.directory, { force: true, recursive: true })
    }
  })

  test('the look for something to send reads this machine only', async () => {
    const w = await world()
    expect(await w.a.publisher.due()).toBe(false)
    w.a.write('one.md', '1')
    expect(await w.a.publisher.due()).toBe(true)
    expect(w.server.requests).toHaveLength(0)
    await w.a.sync()
    expect(await w.a.publisher.due()).toBe(false)
    w.a.write('one.md', 'changed')
    expect(await w.a.publisher.due()).toBe(true)
    // Too large to ever be sent: never a reason to ask Adea.
    await w.a.sync()
    w.a.write('large.bin', '')
    truncateSync(join(w.a.root, 'large.bin'), MAX_SYNC_OBJECT_BYTES + 1)
    expect(await w.a.publisher.due()).toBe(false)
  })

  test('status tells offline and a full quota apart from other failures, and reads usage', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'pi-sync-status-'))
    let made = 0
    const engine = (
      client: Record<string, unknown>,
      options: Partial<Parameters<typeof createPiSyncEngine>[0]> = {}
    ) => {
      made += 1
      return createPiSyncEngine({
        statePath: join(directory, `state-${made}.json`),
        ...options,
        log: () => undefined,
        client: () =>
          ({
            clock: () => undefined,
            pull: async () => ({ entries: [], rejected: [], cursor: 0, waitingForKey: false }),
            putObject: async () => {
              throw new DeviceSyncRequestError('SYNC_QUOTA_EXCEEDED', 413)
            },
            getObject: async () => new Uint8Array(),
            release: async () => undefined,
            usage: async () => ({ usedBytes: 10, quotaBytes: 10 }),
            ...client,
          }) as never,
      })
    }
    try {
      const offline = engine({
        pull: async () => {
          throw new TypeError('fetch failed')
        },
      })
      expect(await offline.syncOnce()).toEqual({ status: 'failed', code: 'SYNC_OFFLINE' })
      expect(offline.status().state).toBe('offline')

      // A put refused for quota is logged per file; the round still reads as storage full.
      const artifactsRoot = join(directory, 'Artifacts')
      mkdirSync(artifactsRoot, { recursive: true })
      writeFileSync(join(artifactsRoot, 'big.txt'), 'too much')
      const logs: string[] = []
      const full = engine(
        {},
        {
          publisher: createPiSyncPublisher({
            statePath: join(directory, 'published.json'),
            artifactsRoot,
            log: (code) => logs.push(code),
          }),
        }
      )
      await full.syncOnce()
      expect(full.status().state).toBe('storage_full')
      expect(await full.usage()).toEqual({ usedBytes: 10, quotaBytes: 10 })

      const broken = engine({
        pull: async () => {
          throw new DeviceSyncRequestError('SYNC_UNAVAILABLE', 503)
        },
      })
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
      statePath: join(directory, 'state.json'),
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

  test('turning sync off in the middle of a round starts no other step, and on again it goes on', async () => {
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    const w = await world()
    w.a.write('one.md', '1')
    const real = w.rawA()
    let pulls = 0
    const engine = createPiSyncEngine({
      statePath: w.a.statePath,
      now: w.now,
      log: () => undefined,
      publisher: w.a.publisher,
      client: () => ({
        ...real,
        pull: async (...args: Parameters<typeof real.pull>) => {
          pulls += 1
          await held
          return real.pull(...args)
        },
      }),
    })
    const round = engine.syncOnce()
    await until(() => pulls === 1, 'the pull')
    engine.stop()
    // On again before that pull answered: the new engine waits for it, then sends once.
    const next = w.a.sync()
    release()
    expect(await round).toEqual({ status: 'stopped' })
    expect(await next).toEqual({ status: 'synced' })
    expect(w.server.log).toHaveLength(1)
  })

  test('no plaintext name, path or content reaches the server or a log line', async () => {
    const w = await world()
    w.a.write('canary-dir-7c21/canary-name-7c21.txt', 'canary-body-7c21')
    await w.a.sync()
    await w.b.sync()
    w.a.write('canary-dir-7c21/canary-name-7c21.txt', 'canary-body-7c21 edited')
    await w.a.sync()
    expect(w.server.log).toHaveLength(2)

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
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(logs).toEqual([])
    w.a.engine.stop()

    const library = browser()
    const snapshot = await library.refresh()
    const day = new Date(t0).toISOString().slice(0, 10)
    expect(kinds(snapshot).toSorted()).toEqual(
      [
        'artifacts:Release plan.md',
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

  test('a stopped Pi host sends no history, says so with a code, and artifacts still sync', async () => {
    const { w, host, artifact, logs } = await setup()
    host.available = false
    artifact('notes.md', 'still syncing')
    expect(await w.a.sync()).toEqual({ status: 'synced' })
    expect(logs).toEqual(['SYNC_SESSIONS_UNAVAILABLE'])
    expect(kinds(await createSyncedLibrary(w.rawB()).refresh())).toEqual(['artifacts:notes.md'])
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

    // Once B holds ck 2 it follows.
    w.b.held.keys = [w.ck2, w.ck1]
    expect(await w.b.sync()).toEqual({ status: 'synced' })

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

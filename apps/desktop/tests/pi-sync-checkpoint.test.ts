// Log compaction on the desktop (sync-compaction design 2.6, 2.7 and 3.5): the coordinating manager writes
// checkpoints behind a flag and the rollout gate; a device whose cursor was pruned past adopts the
// latest one, with its library and its rewrap view; every device acknowledges how far it read only
// once that is saved; and a server from before compaction (404) leaves the round synced, the
// acknowledgement a quiet no-op and the writer off.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
import type { SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { createDeviceSync } from '@adea-ai/api-client/device-sync'
import { createSyncedLibrary } from '@adea-ai/api-client/synced-library'
import {
  checkpointReadersCurrent,
  createPiSyncCheckpointer,
  piSyncCheckpointsEnabled,
  piSyncCheckpointReaderVersion,
  piSyncCheckpointViewPath,
  PI_SYNC_CHECKPOINT_BACKOFF_MS,
  PI_SYNC_CHECKPOINT_READER_FLOOR,
  PI_SYNC_TOMBSTONE_MS,
} from '../shell/src/pi-device/sync/checkpoint'
import { createPiSyncEngine } from '../shell/src/pi-device/sync/engine'
import { createPiSyncLibrarySource } from '../shell/src/pi-device/sync/library-state'
import { createPiSyncPublisher } from '../shell/src/pi-device/sync/publish'
import { createPiSyncRewrapper } from '../shell/src/pi-device/sync/rewrap'
import { readPiSyncState } from '../shell/src/pi-device/sync/state'
import {
  fakeServer,
  issuedAt,
  workspaceId,
  adeaWorkspaceId,
} from '../../../packages/api-client/tests/unit/device-sync-fake-server'

const DAY_MS = 24 * 60 * 60_000

type Intercept = (action: string) => Promise<Response | undefined> | Response | undefined

async function world(
  options: { checkpoints?: boolean; readersCurrent?: () => Promise<boolean> } = {}
) {
  const keys = {
    a: await generateRelaySigningKeyPair('device'),
    b: await generateRelaySigningKeyPair('device'),
  }
  const entry = (key: RelaySigningKeyPair, deviceId: string) => ({
    senderKeyId: key.keyId,
    kind: 'device' as const,
    principalId: 'user-1',
    deviceId,
    signingPublicKey: key.publicKey,
    approvedAt: issuedAt,
  })
  const keyring: AuthorizedSenderKeyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId,
      revision: 1,
      issuedAt,
      primaryDeviceId: 'device-a',
      primarySigningKeyId: keys.a.keyId,
      entries: [entry(keys.a, 'device-a'), entry(keys.b, 'device-b')],
    },
    keys.a
  )
  const ck1: ContentKey = await importContentKey(1, (await generateContentKey(1)).raw)
  const clock = { ms: Date.parse('2026-11-14T00:10:00.000Z') }
  const now = () => new Date((clock.ms += 1000))
  const server = fakeServer(keyring, now)
  const intercepts: Intercept[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'https://octy.ink')
    const action = url.pathname.split('/sync/')[1] ?? ''
    const intercept = intercepts.shift()
    const answer = intercept ? await intercept(action) : undefined
    return answer ?? server.fetch(input, init)
  }) as typeof globalThis.fetch
  const directory = mkdtempSync(join(tmpdir(), 'pi-sync-checkpoint-'))
  const client = (
    key: RelaySigningKeyPair,
    hlc?: SyncHlc,
    viaServer = false,
    readKeyring: () => Promise<AuthorizedSenderKeyring> = async () => keyring
  ) =>
    createDeviceSync({
      fetch: viaServer ? server.fetch : fetch,
      workspaceId: adeaWorkspaceId,
      controlPlaneWorkspaceId: workspaceId,
      signingKey: () => key,
      keyring: readKeyring,
      contentKeys: async () => [ck1],
      now,
      ...(hlc ? { hlc } : {}),
    })
  const device = (name: 'a' | 'b') => {
    const key = keys[name]
    const root = join(directory, name, 'Artifacts')
    const statePath = join(directory, name, 'state.json')
    const viewPath = piSyncCheckpointViewPath(join(directory, name), workspaceId)
    const logs: string[] = []
    let round: ReturnType<typeof createDeviceSync> | undefined
    const checkpointer =
      name === 'a'
        ? createPiSyncCheckpointer({
            statePath: viewPath,
            controlPlaneWorkspaceId: workspaceId,
            keyId: key.keyId,
            enabled: () =>
              piSyncCheckpointsEnabled({
                ADEA_SYNC_CHECKPOINTS: options.checkpoints === false ? undefined : 'on',
              }),
            readersCurrent: options.readersCurrent ?? (async () => true),
            now,
            log: (code) => logs.push(code),
          })
        : undefined
    const rewrapper =
      name === 'a'
        ? createPiSyncRewrapper({
            statePath: join(directory, name, 'heads.json'),
            log: (code) => logs.push(code),
          })
        : undefined
    const engine = createPiSyncEngine({
      statePath,
      now,
      log: (code) => logs.push(code),
      publisher: createPiSyncPublisher({
        statePath: join(directory, name, 'published.json'),
        artifactsRoot: root,
        now,
        log: (code) => logs.push(code),
      }),
      client: (hlc) => (round = client(key, hlc)),
      ...(rewrapper ? { rewrapper } : {}),
      ...(checkpointer
        ? {
            checkpointer: {
              observe: checkpointer.observe,
              write: async (sync: unknown) => {
                if (round && sync === round) await checkpointer.write(round)
              },
            },
          }
        : {}),
    })
    const file = (path: string) => join(root, ...path.split('/'))
    return {
      key,
      statePath,
      viewPath,
      logs,
      engine,
      sync: () => engine.syncOnce(),
      write(path: string, text: string) {
        mkdirSync(join(file(path), '..'), { recursive: true })
        writeFileSync(file(path), text)
      },
      view: () => JSON.parse(readFileSync(viewPath, 'utf8')),
    }
  }
  return {
    server,
    keyring,
    keys,
    clock,
    directory,
    a: device('a'),
    b: device('b'),
    client,
    /** Answers the next request through `intercept` (undefined passes it on). */
    intercept(next: Intercept) {
      intercepts.push(next)
    },
    /** Passes every request on until `action` comes, then answers that one through `answer`. */
    on(action: string, answer: () => Promise<Response | undefined> | Response | undefined) {
      const wait: Intercept = (seen) => {
        if (seen !== action) {
          intercepts.unshift(wait)
          return undefined
        }
        return answer()
      }
      intercepts.push(wait)
    },
  }
}

type World = Awaited<ReturnType<typeof world>>

const checkpointActions = (w: World) =>
  w.server.requests
    .map((request) => new URL(request.url).pathname.split('/sync/')[1])
    .filter((action) => action === 'checkpoint' || action === 'register')

/** Only codes are logged: never a path, a name or a byte of content. */
function expectCodesOnly(logs: readonly string[]) {
  for (const line of logs) expect(line).toMatch(/^[A-Z0-9_]+$/)
}

describe('the checkpoint rollout gate', () => {
  const ring = (devices: { deviceId: string; revokedAt?: string }[]) => ({
    entries: [
      ...devices.map((device, index) => ({
        senderKeyId: `dpk_${String(index).repeat(32)}`,
        kind: 'device' as const,
        deviceId: device.deviceId,
        ...(device.revokedAt ? { revokedAt: device.revokedAt } : {}),
      })),
      { senderKeyId: `dpk_${'s'.repeat(32)}`, kind: 'session' as const },
    ],
  })
  const node = (id: string, softwareVersion: string) => ({
    controlPlaneRuntimeNodeRefId: id,
    softwareVersion,
  })

  test('opens only when every unrevoked device runs a version that reads checkpoints', () => {
    const keyring = ring([{ deviceId: 'rnr_a' }, { deviceId: 'rnr_b' }]) as never
    const current = PI_SYNC_CHECKPOINT_READER_FLOOR
    expect(
      checkpointReadersCurrent(keyring, [node('rnr_a', current), node('rnr_b', '9.0.0')], current)
    ).toBe(true)
    // One machine still on an older release keeps the writer off.
    expect(
      checkpointReadersCurrent(keyring, [node('rnr_a', current), node('rnr_b', '0.139.0')], current)
    ).toBe(false)
    // A device Adea does not list counts as old.
    expect(checkpointReadersCurrent(keyring, [node('rnr_a', current)], current)).toBe(false)
    // A revoked device reads nothing more, and sessions run the web app Adea serves.
    expect(
      checkpointReadersCurrent(
        ring([{ deviceId: 'rnr_a' }, { deviceId: 'rnr_old', revokedAt: issuedAt }]) as never,
        [node('rnr_a', current), node('rnr_old', '0.1.0')],
        current
      )
    ).toBe(true)
  })

  test('requires an explicitly named, valid compatible release', () => {
    expect(piSyncCheckpointReaderVersion({})).toBeUndefined()
    expect(
      piSyncCheckpointReaderVersion({ ADEA_SYNC_CHECKPOINT_READER_VERSION: '0.139.0' })
    ).toBeUndefined()
    expect(
      piSyncCheckpointReaderVersion({ ADEA_SYNC_CHECKPOINT_READER_VERSION: '999.0.0-invalid' })
    ).toBeUndefined()
    expect(piSyncCheckpointReaderVersion({ ADEA_SYNC_CHECKPOINT_READER_VERSION: '0.140.0' })).toBe(
      '0.140.0'
    )
    const keyring = ring([{ deviceId: 'rnr_a' }]) as never
    expect(checkpointReadersCurrent(keyring, [node('rnr_a', '999.0.0-invalid')], '0.140.0')).toBe(
      false
    )
  })

  test('the writer is off unless ADEA_SYNC_CHECKPOINTS=on', () => {
    expect(piSyncCheckpointsEnabled({})).toBe(false)
    expect(piSyncCheckpointsEnabled({ ADEA_SYNC_CHECKPOINTS: 'true' })).toBe(false)
    expect(piSyncCheckpointsEnabled({ ADEA_SYNC_CHECKPOINTS: 'on' })).toBe(true)
  })
})

describe('the coordinating manager checkpoint writer', () => {
  test('off by default: no checkpoint read, no entry, no view on disk', async () => {
    const w = await world({ checkpoints: false })
    w.a.write('a.txt', 'one')
    expect((await w.a.sync()).status).toBe('synced')
    expect(checkpointActions(w)).toEqual([])
    expect(w.server.checkpoints).toEqual([])
    expect(existsSync(w.a.viewPath)).toBe(false)
  })

  test('writes and registers a checkpoint through the head once turned on', async () => {
    const w = await world()
    w.a.write('a.txt', 'one')
    w.a.write('docs/b.txt', 'two')
    expect((await w.a.sync()).status).toBe('synced')
    expect(w.server.checkpoints).toHaveLength(1)
    const [registered] = w.server.checkpoints
    expect(registered!.throughSeq).toBe(2)
    expect(registered!.prevEntryId).toBeNull()
    expect(registered!.authorKeyId).toBe(w.a.key.keyId)
    const view = w.a.view()
    expect(view.pending).toBeUndefined()
    expect(view.latest.entryId).toBe(registered!.entryId)
    // The view keeps sealed data keys and paths, never a key or content.
    expect(readFileSync(w.a.viewPath, 'utf8')).not.toContain('one')
    // Not due again within the minimum interval, however much is written.
    w.a.write('c.txt', 'three')
    await w.a.sync()
    expect(w.server.checkpoints).toHaveLength(1)
    expectCodesOnly(w.a.logs)
  })

  test('the rollout gate closed: nothing is written, and it is asked again only after a wait', async () => {
    let asked = 0
    const w = await world({
      readersCurrent: async () => {
        asked += 1
        return false
      },
    })
    w.a.write('a.txt', 'one')
    expect((await w.a.sync()).status).toBe('synced')
    expect(w.a.logs).toContain('SYNC_CHECKPOINT_GATE_CLOSED')
    expect(w.server.checkpoints).toEqual([])
    expect(w.server.log).toHaveLength(1)
    await w.a.sync()
    expect(asked).toBe(1)
    w.clock.ms += PI_SYNC_CHECKPOINT_BACKOFF_MS
    await w.a.sync()
    expect(asked).toBe(2)
  })

  test('against a server from before compaction (404): the round is synced, the writer stays off, the ack is a quiet no-op', async () => {
    const w = await world()
    w.server.compactionRoutes(404)
    w.a.write('a.txt', 'one')
    expect((await w.a.sync()).status).toBe('synced')
    expect((await w.b.sync()).status).toBe('synced')
    expect(w.a.logs).toContain('SYNC_CHECKPOINT_UNAVAILABLE')
    expect(w.server.checkpoints).toEqual([])
    expect(w.server.acks).toEqual([])
    // Only the artifact's own entry is in the log: no checkpoint was appended.
    expect(w.server.log).toHaveLength(1)
    // Backed off: the next rounds neither read checkpoints nor fail.
    const asked = checkpointActions(w).length
    w.a.write('b.txt', 'two')
    expect((await w.a.sync()).status).toBe('synced')
    expect((await w.b.sync()).status).toBe('synced')
    expect(checkpointActions(w)).toHaveLength(asked)
    expect(w.b.logs).not.toContain('SYNC_UNAVAILABLE')
    expectCodesOnly([...w.a.logs, ...w.b.logs])
  })

  test('a crash after the append resumes at the registration, with the same entry', async () => {
    const w = await world()
    w.a.write('a.txt', 'one')
    w.on('register', () => Response.json({ code: 'SYNC_UNAVAILABLE' }, { status: 503 }))
    expect((await w.a.sync()).status).toBe('synced')
    expect(w.server.checkpoints).toEqual([])
    const pending = w.a.view().pending
    expect(pending.appended).toBe(true)
    // Resumes from what is on disk, as a relaunch would.
    w.clock.ms += 1000
    await w.a.sync()
    expect(w.server.checkpoints).toHaveLength(1)
    expect(w.server.checkpoints[0]!.entryId).toBe(pending.entryId)
    // One checkpoint entry in the log: the resumed write did not append a second.
    expect(w.server.log.filter((row) => row.entryId === pending.entryId)).toHaveLength(1)
    expect(w.a.view().pending).toBeUndefined()
  })

  test('a pending checkpoint waits if the reader rollout gate closes before resumption', async () => {
    let readersCurrent = true
    const w = await world({ readersCurrent: async () => readersCurrent })
    w.a.write('a.txt', 'one')
    w.on('register', () => Response.json({ code: 'SYNC_UNAVAILABLE' }, { status: 503 }))
    expect((await w.a.sync()).status).toBe('synced')
    const pending = w.a.view().pending
    expect(pending.appended).toBe(true)
    readersCurrent = false
    await w.a.sync()
    expect(w.server.checkpoints).toEqual([])
    expect(w.a.view().pending.entryId).toBe(pending.entryId)
    readersCurrent = true
    w.clock.ms += PI_SYNC_CHECKPOINT_BACKOFF_MS + 1
    await w.a.sync()
    expect(w.server.checkpoints).toHaveLength(1)
    expect(w.server.checkpoints[0]!.entryId).toBe(pending.entryId)
  })

  test('a gate that closes during append prevents checkpoint registration', async () => {
    let checks = 0
    const w = await world({ readersCurrent: async () => ++checks < 3 })
    w.a.write('a.txt', 'one')
    expect((await w.a.sync()).status).toBe('synced')
    expect(w.a.view().pending.appended).toBe(true)
    expect(w.server.checkpoints).toEqual([])
    expect(w.a.logs).toContain('SYNC_CHECKPOINT_GATE_CLOSED')
  })

  test('a lost registration race releases its snapshot and keeps the winner', async () => {
    const w = await world()
    w.a.write('a.txt', 'one')
    const { writeCheckpoint } =
      await import('../../../packages/api-client/tests/unit/device-sync-fake-server')
    w.on('register', async () => {
      // Another write of the primary registers first, naming the same (empty) `prev`.
      await writeCheckpoint(w.client(w.keys.a, undefined, true), {
        primarySigningKeyId: w.keys.a.keyId,
        prev: null,
      })
      return undefined
    })
    expect((await w.a.sync()).status).toBe('synced')
    expect(w.a.logs).toContain('SYNC_CHECKPOINT_CONFLICT')
    expect(w.server.checkpoints).toHaveLength(1)
    const view = w.a.view()
    expect(view.pending).toBeUndefined()
    const released = w.server.requests.filter((request) => request.url.endsWith('/releases'))
    expect(released.length).toBeGreaterThan(0)
  })
})

describe('adopting a checkpoint on the desktop', () => {
  async function compacted() {
    const w = await world()
    w.a.write('keep.txt', 'kept')
    w.a.write('gone.txt', 'gone')
    expect((await w.a.sync()).status).toBe('synced')
    expect((await w.b.sync()).status).toBe('synced')
    // One item is deleted for good.
    const remover = w.client(w.keys.a, undefined, true)
    const gone = (await remover.pull(0)).entries.find(
      (entry) => entry.kind === 'put' && entry.path === 'gone.txt'
    )!
    await remover.deleteItem('artifacts', gone.itemId, { parents: [gone.entryId] })
    expect((await w.a.sync()).status).toBe('synced')
    // Long after, past the tombstone window, a new checkpoint no longer holds the delete.
    w.clock.ms += PI_SYNC_TOMBSTONE_MS + DAY_MS
    w.a.write('new.txt', 'new')
    expect((await w.a.sync()).status).toBe('synced')
    expect(w.server.checkpoints.length).toBeGreaterThanOrEqual(2)
    const latest = w.server.checkpoints.at(-1)!
    w.server.prune(latest.throughSeq)
    return { w, latest }
  }

  test('a round goes on from the snapshot, and sends nothing again', async () => {
    const { w, latest } = await compacted()
    const entries = w.server.log.length
    expect((await w.b.sync()).status).toBe('synced')
    expect(w.b.logs).toContain('SYNC_LOG_COMPACTED_ADOPTED')
    expect(readPiSyncState(w.b.statePath).cursor).toBeGreaterThanOrEqual(latest.throughSeq)
    expect(w.server.log).toHaveLength(entries)
    expectCodesOnly(w.b.logs)
  })

  test('acknowledges only what is saved, after the save', async () => {
    const { w } = await compacted()
    const before = w.server.acks.length
    expect((await w.b.sync()).status).toBe('synced')
    const acks = w.server.acks.slice(before).filter((ack) => ack.readerKeyId === w.b.key.keyId)
    expect(acks.length).toBeGreaterThan(0)
    const saved = readPiSyncState(w.b.statePath).cursor
    for (const ack of acks) expect(ack.appliedSeq).toBeLessThanOrEqual(saved)
    expect(acks.at(-1)!.appliedSeq).toBe(saved)
  })

  test('the library adopts the snapshot and reads only the tail after it', async () => {
    const { w, latest } = await compacted()
    const source = createPiSyncLibrarySource({
      statePath: join(w.directory, 'b', 'library.json'),
      binding: { controlPlaneWorkspaceId: workspaceId, selfKeyId: w.keys.b.keyId },
      keyring: async () => w.keyring,
      // As the shell wires it: the library reads the keyring through the client it is handed.
      client: (readKeyring) => w.client(w.keys.b, undefined, false, readKeyring),
      log: () => undefined,
      saveDelayMs: 60_000,
    })
    const library = createSyncedLibrary(source)
    const snapshot = await library.refresh()
    await source.flush()
    const paths = snapshot.items.map((item) => item.name).toSorted()
    expect(paths).toEqual(['keep.txt', 'new.txt'])
    const text = readFileSync(join(w.directory, 'b', 'library.json'), 'utf8')
    const kept = JSON.parse(text.slice(0, text.indexOf('\n')))
    expect(kept.cursor).toBeGreaterThanOrEqual(latest.throughSeq)
    expect(kept.vouched.length).toBeGreaterThan(0)
  })

  test("the primary's rewrap view resets to the snapshot", async () => {
    const { w } = await compacted()
    const path = join(w.directory, 'a', 'heads.json')
    const heads = JSON.parse(readFileSync(path, 'utf8'))
    // A view behind the floor, holding an item the snapshot no longer has.
    const stale = `sit_${'f'.repeat(32)}`
    writeFileSync(
      path,
      `${JSON.stringify({ ...heads, cursor: 1, items: { ...heads.items, [stale]: { namespace: 'files', heads: [] } } })}\n`
    )
    const rewrapper = createPiSyncRewrapper({ statePath: path, log: () => undefined })
    const sync = w.client(w.keys.a)
    const pulled = await sync.pull(0)
    expect(pulled.base).toBeDefined()
    rewrapper.observe(pulled.entries, 0, pulled.cursor, pulled.base)
    // A round's rewrap saves the view (nothing to rewrap: one content key version).
    expect(await rewrapper.rewrap(sync)).toBe(false)
    const reset = JSON.parse(readFileSync(path, 'utf8'))
    expect(reset.cursor).toBe(pulled.cursor)
    expect(reset.items[stale]).toBeUndefined()
    expect(Object.keys(reset.items).toSorted()).toEqual(Object.keys(heads.items).toSorted())
  })
})

// The sync engine saves its state once per step and between network writes at most once per
// PI_SYNC_CHECKPOINT_MS, never once per item: with thousands of items a per-item save rewrote the
// whole file thousands of times a round on the desktop's main thread.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createPiSyncEngine,
  PI_SYNC_CHECKPOINT_MS,
  type PiSyncClient,
} from '../shell/src/pi-device/sync/engine'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function folderOf(count: number) {
  const base = mkdtempSync(join(tmpdir(), 'pi-sync-save-'))
  directories.push(base)
  const root = join(base, 'folder')
  mkdirSync(root)
  for (let index = 0; index < count; index += 1)
    writeFileSync(join(root, `file-${index}.txt`), `content ${index}`)
  return { base, root, statePath: join(base, 'state.json') }
}

function client(putDelayMs = 0, onPut = () => {}) {
  let seq = 0
  let puts = 0
  const sync = {
    clock: () => undefined,
    putObject: async () => {
      puts += 1
      if (putDelayMs > 0) await Bun.sleep(putDelayMs)
      onPut()
      return { entryId: `entry-${(seq += 1)}` }
    },
    deleteItem: async () => ({ entryId: `entry-${(seq += 1)}` }),
    pull: async (cursor: number) => ({ entries: [], rejected: [], cursor, waitingForKey: false }),
    getObject: async () => new Uint8Array(),
    release: async () => undefined,
    rewrap: async () => undefined,
    contentKeyVersion: async () => 1,
  } as unknown as PiSyncClient
  return { sync, puts: () => puts }
}

/** A client whose pull returns the writes it took, as the log does. */
function echoClient() {
  const entries: unknown[] = []
  let seq = 0
  return {
    clock: () => undefined,
    putObject: async (
      _namespace: string,
      itemId: string,
      bytes: Uint8Array,
      meta: { path: string; parents: string[]; mtimeMs?: number }
    ) => {
      const entryId = `entry-${(seq += 1)}`
      const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
      entries.push({
        namespace: 'files',
        kind: 'put',
        itemId,
        entryId,
        objectId: `object-${entryId}`,
        path: meta.path,
        parents: meta.parents,
        plaintextSha256: `sha256:${sha}`,
        dataKey: 'key',
        authorKeyId: 'key-1',
        mtimeMs: meta.mtimeMs,
        size: bytes.length,
        hlc: String(seq).padStart(12, '0'),
      })
      return { entryId }
    },
    deleteItem: async () => ({ entryId: `entry-${(seq += 1)}` }),
    pull: async (cursor: number) => ({
      entries: entries.slice(cursor),
      rejected: [],
      cursor: entries.length,
      waitingForKey: false,
    }),
    getObject: async () => new Uint8Array(),
    release: async () => undefined,
    rewrap: async () => undefined,
    contentKeyVersion: async () => 1,
  } as unknown as PiSyncClient
}

describe('sync state saves', () => {
  test('an idle round writes nothing, and a round that sent writes keeps every sent marker', async () => {
    const { root, statePath } = folderOf(300)
    const fake = client()
    const engine = createPiSyncEngine({
      root,
      statePath,
      keyId: 'key-1',
      client: () => fake.sync,
      watch: false,
      reconcile: false,
      log: () => undefined,
    })
    expect((await engine.syncOnce()).status).toBe('synced')
    expect(fake.puts()).toBe(300)
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    const items = Object.values(saved.items) as Array<{ sent?: string; path?: string }>
    expect(items).toHaveLength(300)
    expect(items.every((item) => typeof item.sent === 'string' && item.path)).toBe(true)

    const before = statSync(statePath, { bigint: true })
    expect((await engine.syncOnce()).status).toBe('synced')
    const after = statSync(statePath, { bigint: true })
    // Replaced by rename on every write, so an unchanged inode and mtime mean no write at all.
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeNs).toBe(before.mtimeNs)
    expect(fake.puts()).toBe(300)
    engine.stop()
  })

  test('an idle round over synced files stats none of them one by one', async () => {
    const { root, statePath } = folderOf(200)
    const fake = echoClient()
    const engine = createPiSyncEngine({
      root,
      statePath,
      keyId: 'key-1',
      client: () => fake,
      watch: false,
      reconcile: false,
      log: () => undefined,
    })
    expect((await engine.syncOnce()).status).toBe('synced')
    // The round after the first folds this device's own writes back in.
    expect((await engine.syncOnce()).status).toBe('synced')
    const lstat = spyOn(fs, 'lstatSync')
    try {
      expect((await engine.syncOnce()).status).toBe('synced')
      // The folder walk is asynchronous; each item already at its winner is skipped unread.
      expect(lstat.mock.calls.length).toBeLessThan(10)
    } finally {
      lstat.mockRestore()
      engine.stop()
    }
  })

  test('between slow network writes the state is checkpointed about once per interval', async () => {
    const { base, root, statePath } = folderOf(40)
    // Each write takes 60 ms of the engine's clock and 5 ms of the test's time.
    let ahead = 0
    const clock = performance.now.bind(performance)
    const now = spyOn(performance, 'now').mockImplementation(() => clock() + ahead)
    const fake = client(5, () => (ahead += 55))
    let renames = 0
    const watcher = (await import('node:fs')).watch(base, (event, name) => {
      if (name === 'state.json' && event === 'rename') renames += 1
    })
    const engine = createPiSyncEngine({
      root,
      statePath,
      keyId: 'key-1',
      client: () => fake.sync,
      watch: false,
      reconcile: false,
      log: () => undefined,
    })
    let elapsed = performance.now()
    try {
      expect((await engine.syncOnce()).status).toBe('synced')
      elapsed = performance.now() - elapsed
    } finally {
      now.mockRestore()
    }
    // fs.watch delivers the last renames after syncOnce returns; there is no flush call, so a
    // short wait lets them be counted before the watcher closes.
    await Bun.sleep(50)
    watcher.close()
    engine.stop()
    // 40 writes of 60 ms each: a handful of checkpoints, not one per file.
    expect(renames).toBeGreaterThan(0)
    expect(renames).toBeLessThanOrEqual(Math.ceil(elapsed / PI_SYNC_CHECKPOINT_MS) + 3)
    expect(renames).toBeLessThan(40)
  })
})

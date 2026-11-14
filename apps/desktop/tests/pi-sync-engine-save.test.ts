// The sync engine saves its state once per step and between network writes at most once per
// PI_SYNC_CHECKPOINT_MS, never once per item: with thousands of items a per-item save rewrote the
// whole file thousands of times a round on the desktop's main thread.
import { afterEach, describe, expect, test } from 'bun:test'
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

function client(putDelayMs = 0) {
  let seq = 0
  let puts = 0
  const sync = {
    clock: () => undefined,
    putObject: async () => {
      puts += 1
      if (putDelayMs > 0) await Bun.sleep(putDelayMs)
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

  test('between slow network writes the state is checkpointed about once per interval', async () => {
    const { base, root, statePath } = folderOf(40)
    const fake = client(60)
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
    const started = performance.now()
    expect((await engine.syncOnce()).status).toBe('synced')
    const elapsed = performance.now() - started
    await Bun.sleep(50)
    watcher.close()
    engine.stop()
    // 40 writes of 60 ms each: a handful of checkpoints, not one per file.
    expect(renames).toBeGreaterThan(0)
    expect(renames).toBeLessThanOrEqual(Math.ceil(elapsed / PI_SYNC_CHECKPOINT_MS) + 3)
    expect(renames).toBeLessThan(40)
  })
})

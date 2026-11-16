// The engine's checks of what is already on disk (is this file still the version the log gave? are
// these the winner's bytes? is a conflict copy's path free?) hash through folder.ts hashFileAt: a
// file over 4 MiB is read off the main thread a slice at a time, never with readFileSync, and the
// loop turns between slices. A 256 MiB file used to hold the shell for about half a second per check.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPiSyncEngine, type PiSyncClient } from '../shell/src/pi-device/sync/engine'
import {
  createFolderWrites,
  hashFileAt,
  LARGE_FILE_BYTES,
} from '../shell/src/pi-device/sync/folder'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function scratch() {
  const base = mkdtempSync(join(tmpdir(), 'pi-sync-conflict-hash-'))
  directories.push(base)
  return base
}

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

/** Counts readFileSync calls on files larger than the slice size. */
function blockingLargeReads() {
  const real = fs.readFileSync
  const large: string[] = []
  const spy = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof real>) => {
    const value = real(...args)
    if (typeof value !== 'string' && value.byteLength > LARGE_FILE_BYTES)
      large.push(String(args[0]))
    return value
  }) as typeof real)
  return { large, restore: () => spy.mockRestore() }
}

/** A log in memory, with puts another device made. */
function remote() {
  const entries: Record<string, unknown>[] = []
  const objects = new Map<string, Uint8Array>()
  const gets: string[] = []
  const client = {
    clock: () => undefined,
    putObject: async () => {
      throw new Error('no writes expected')
    },
    deleteItem: async () => {
      throw new Error('no writes expected')
    },
    pull: async (cursor: number) => ({
      entries: entries.slice(cursor),
      rejected: [],
      cursor: entries.length,
      waitingForKey: false,
    }),
    getObject: async (version: { objectId: string }) => {
      gets.push(version.objectId)
      return objects.get(version.objectId)!
    },
    release: async () => undefined,
    rewrap: async () => undefined,
    contentKeyVersion: async () => 1,
  } as unknown as PiSyncClient
  function put(itemId: string, path: string, bytes: Uint8Array, parents: string[] = []) {
    const index = entries.length + 1
    const entryId = `entry-${index}`
    const objectId = `object-${index}`
    objects.set(objectId, bytes)
    entries.push({
      namespace: 'files',
      kind: 'put',
      itemId,
      entryId,
      objectId,
      path,
      parents,
      plaintextSha256: sha(bytes),
      dataKey: 'key',
      authorKeyId: 'key-a',
      size: bytes.length,
      mtimeMs: 1_700_000_000_000,
      hlc: String(index).padStart(12, '0'),
    })
    return entryId
  }
  return { client, put, gets }
}

function engineFor(client: PiSyncClient) {
  const base = scratch()
  const root = join(base, 'folder')
  mkdirSync(root, { recursive: true })
  const engine = createPiSyncEngine({
    root,
    statePath: join(base, 'state.json'),
    keyId: 'key-b',
    client: () => client,
    watch: false,
    reconcile: false,
    log: () => undefined,
  })
  return { root, engine }
}

describe('hashing what is on disk', () => {
  test('a large file is hashed a slice at a time off the main thread, with turns between', async () => {
    const root = scratch()
    const bytes = randomBytes(LARGE_FILE_BYTES * 3 + 7)
    writeFileSync(join(root, 'big.bin'), bytes)
    const blocking = blockingLargeReads()
    let turns = 0
    let ticking = true
    const tick = () => {
      turns += 1
      if (ticking) setImmediate(tick)
    }
    setImmediate(tick)
    try {
      expect(await hashFileAt(join(root, 'big.bin'))).toBe(sha(bytes))
    } finally {
      ticking = false
      blocking.restore()
    }
    expect(blocking.large).toEqual([])
    expect(turns).toBeGreaterThanOrEqual(Math.ceil(bytes.byteLength / LARGE_FILE_BYTES) - 1)
  })

  test("a step's pending write is hashed from its temporary file", async () => {
    const root = scratch()
    const writes = createFolderWrites(root)
    const bytes = randomBytes(LARGE_FILE_BYTES + 1)
    await writes.write('pending.bin', bytes)
    expect(await writes.hash('pending.bin')).toBe(sha(bytes))
    expect((await writes.readAndHash('pending.bin')).sha256).toBe(sha(bytes))
    writes.discard()
  })

  test('a large synced file whose stat changed but not its bytes takes the next version, unread in one go', async () => {
    const log = remote()
    const first = randomBytes(LARGE_FILE_BYTES + 4096)
    const entry = log.put('item-1', 'video.bin', first)
    const { root, engine } = engineFor(log.client)
    expect((await engine.syncOnce()).status).toBe('synced')
    // Touched, not edited: the check has to hash it.
    utimesSync(join(root, 'video.bin'), new Date(), new Date(Date.now() + 5_000))
    const second = randomBytes(LARGE_FILE_BYTES + 8192)
    log.put('item-1', 'video.bin', second, [entry])
    const blocking = blockingLargeReads()
    try {
      expect((await engine.syncOnce()).status).toBe('synced')
    } finally {
      blocking.restore()
    }
    expect(blocking.large).toEqual([])
    // Recognised as unchanged, so the new version replaced it; nothing was sent back.
    expect(readFileSync(join(root, 'video.bin')).equals(second)).toBe(true)
  })

  test('the same large bytes already at the path are adopted without a download', async () => {
    const log = remote()
    const bytes = randomBytes(LARGE_FILE_BYTES + 4096)
    log.put('item-1', 'video.bin', bytes)
    const { root, engine } = engineFor(log.client)
    writeFileSync(join(root, 'video.bin'), bytes)
    const blocking = blockingLargeReads()
    try {
      expect((await engine.syncOnce()).status).toBe('synced')
    } finally {
      blocking.restore()
    }
    expect(blocking.large).toEqual([])
    expect(log.gets).toEqual([])
    expect(readFileSync(join(root, 'video.bin')).equals(bytes)).toBe(true)
  })
})

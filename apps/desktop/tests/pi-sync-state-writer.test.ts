// The sync state file is written off the main thread (state.ts createPiSyncStateWriter): through a
// temporary file, fsync, rename and directory fsync, one write at a time, the newest text winning.
// A crash or a failed write leaves the previous state whole; a step's files are renamed into place
// only once the state they belong to is on disk.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { writeFileDurablyAsync } from '../shell/src/durable-file'
import { createPiSyncEngine, type PiSyncClient } from '../shell/src/pi-device/sync/engine'
import { createPiSyncStateWriter, readPiSyncState } from '../shell/src/pi-device/sync/state'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pi-sync-state-')))
  directories.push(base)
  return base
}

describe('sync state writer', () => {
  test('writes queued while one is on its way collapse into the newest', async () => {
    const path = join(scratch(), 'state.json')
    const written: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const writer = createPiSyncStateWriter(path, async (file, text) => {
      if (written.length === 0) await gate
      written.push(text)
      await writeFileDurablyAsync(file, text)
    })
    writer.write('one')
    // write() returns at once; nothing is on disk until the writes run.
    expect(writer.busy).toBe(true)
    for (const text of ['two', 'three', 'four']) writer.write(text)
    release()
    await writer.idle()
    expect(written).toEqual(['one', 'four'])
    expect(readFileSync(path, 'utf8')).toBe('four')
    expect(writer.busy).toBe(false)
  })

  test('a write cut off before its rename leaves the previous state whole, and reports once', async () => {
    const base = scratch()
    const path = join(base, 'state.json')
    const writer = createPiSyncStateWriter(path)
    writer.write('{"version":1,"cursor":1,"items":{},"superseded":[]}\n')
    await writer.idle()
    const rename = spyOn(fsp, 'rename').mockImplementationOnce((async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }) as typeof fsp.rename)
    try {
      writer.write('{"version":1,"cursor":2,"items":{},"superseded":[]}\n')
      await expect(writer.idle()).rejects.toMatchObject({ code: 'ENOSPC' })
    } finally {
      rename.mockRestore()
    }
    expect(readPiSyncState(path).cursor).toBe(1)
    expect(readdirSync(base)).toEqual(['state.json'])
    // Reported once; the next write goes through.
    await writer.idle()
    writer.write('{"version":1,"cursor":3,"items":{},"superseded":[]}\n')
    await writer.idle()
    expect(readPiSyncState(path).cursor).toBe(3)
  })
})

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

function remote(count: number) {
  const objects = new Map<string, Uint8Array>()
  const entries = Array.from({ length: count }, (_, index) => {
    const bytes = new TextEncoder().encode(`content ${index}`)
    objects.set(`object-${index}`, bytes)
    return {
      namespace: 'files',
      kind: 'put',
      itemId: `item-${index}`,
      entryId: `entry-${index}`,
      objectId: `object-${index}`,
      path: `d/f${index}.txt`,
      parents: [],
      plaintextSha256: sha(bytes),
      dataKey: 'key',
      authorKeyId: 'key-a',
      size: bytes.length,
      hlc: String(index + 1).padStart(12, '0'),
    }
  })
  return {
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
    getObject: async (version: { objectId: string }) => objects.get(version.objectId)!,
    release: async () => undefined,
    rewrap: async () => undefined,
    contentKeyVersion: async () => 1,
  } as unknown as PiSyncClient
}

function engine(base: string, client: PiSyncClient) {
  const root = join(base, 'folder')
  mkdirSync(root, { recursive: true })
  return {
    root,
    statePath: join(base, 'state.json'),
    engine: createPiSyncEngine({
      root,
      statePath: join(base, 'state.json'),
      keyId: 'key-b',
      client: () => client,
      watch: false,
      reconcile: false,
      log: () => undefined,
    }),
  }
}

describe('sync state saves in an engine round', () => {
  test('the folded log is on disk before the first file is renamed into place', async () => {
    const base = scratch()
    const { root, statePath, engine: sync } = engine(base, remote(5))
    const real = fsp.rename
    const cursorsAtRename: number[] = []
    const rename = spyOn(fsp, 'rename').mockImplementation((async (from: string, to: string) => {
      if (to.startsWith(root)) cursorsAtRename.push(readPiSyncState(statePath).cursor)
      return real(from, to)
    }) as typeof fsp.rename)
    try {
      expect((await sync.syncOnce()).status).toBe('synced')
    } finally {
      rename.mockRestore()
    }
    expect(cursorsAtRename).toEqual([5, 5, 5, 5, 5])
    const saved = readPiSyncState(statePath)
    expect(Object.values(saved.items).every((item) => item.sha256 && item.entryId)).toBe(true)
  })

  test('a state write that fails fails the round, and the next round writes the state again', async () => {
    const base = scratch()
    const { statePath, engine: sync } = engine(base, remote(3))
    const real = fsp.rename
    let refused = 0
    const rename = spyOn(fsp, 'rename').mockImplementation((async (from: string, to: string) => {
      if (to === statePath && refused === 0) {
        refused += 1
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
      }
      return real(from, to)
    }) as typeof fsp.rename)
    try {
      expect(await sync.syncOnce()).toEqual({ status: 'failed', code: 'SYNC_FS_EIO' })
    } finally {
      rename.mockRestore()
    }
    expect(refused).toBe(1)
    // No temporary state file is left beside it.
    expect(readdirSync(dirname(statePath)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    expect((await sync.syncOnce()).status).toBe('synced')
    const saved = readPiSyncState(statePath)
    expect(saved.cursor).toBe(3)
    expect(Object.values(saved.items).every((item) => item.sha256 && item.entryId)).toBe(true)
  })

  test('a damaged state file is never replaced by a round', async () => {
    const base = scratch()
    const { statePath, engine: sync } = engine(base, remote(1))
    writeFileSync(statePath, '{"version":1,"cursor":')
    expect((await sync.syncOnce()).status).toBe('failed')
    expect(readFileSync(statePath, 'utf8')).toBe('{"version":1,"cursor":')
  })
})

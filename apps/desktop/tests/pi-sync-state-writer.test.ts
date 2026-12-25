// The sync state file is written off the main thread (state.ts createPiSyncStateWriter): through a
// temporary file, fsync, rename and directory fsync, one write at a time, the newest text winning.
// A crash or a failed write leaves the previous state whole.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fsp from 'node:fs/promises'
import {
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

/** An engine that reads a log of `count` entries. */
function engine(base: string, count: number) {
  const statePath = join(base, 'state.json')
  const client = {
    clock: () => undefined,
    pull: async () => ({ entries: [], rejected: [], cursor: count, waitingForKey: false }),
  } as unknown as PiSyncClient
  return {
    statePath,
    engine: createPiSyncEngine({ statePath, client: () => client, log: () => undefined }),
  }
}

describe('sync state saves in an engine round', () => {
  test('a state write that fails fails the round, and the next round writes the state again', async () => {
    const base = scratch()
    const { statePath, engine: sync } = engine(base, 3)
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
    expect(readPiSyncState(statePath).cursor).toBe(3)
  })

  test('a damaged state file is never replaced by a round', async () => {
    const base = scratch()
    const { statePath, engine: sync } = engine(base, 1)
    writeFileSync(statePath, '{"version":1,"cursor":')
    expect((await sync.syncOnce()).status).toBe('failed')
    expect(readFileSync(statePath, 'utf8')).toBe('{"version":1,"cursor":')
  })
})

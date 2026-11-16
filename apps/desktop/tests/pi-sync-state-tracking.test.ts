// A sync state save serializes only the items that changed since the last save, and nothing when
// none did (state.ts trackPiSyncState). The chunks it hands the writer always join to exactly the
// whole state's JSON; under tests every save checks that, so a change the tracking cannot see
// fails loudly instead of going unsaved.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeFileDurablyAsync } from '../shell/src/durable-file'
import {
  emptyPiSyncState,
  serializePiSyncState,
  trackPiSyncState,
  type PiSyncState,
  type SyncedItem,
} from '../shell/src/pi-device/sync/state'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function item(index: number): SyncedItem {
  return {
    itemId: `item-${index}`,
    path: `d/f${index}.txt`,
    sha256: `sha256:${index}`,
    size: index,
    mtimeMs: 1_700_000_000_000 + index,
    metadata: `meta-${index}`,
    heads: [
      {
        namespace: 'files',
        kind: 'put',
        itemId: `item-${index}`,
        entryId: `entry-${index}`,
        objectId: `object-${index}`,
        path: `d/f${index}.txt`,
        parents: [],
      } as unknown as SyncedItem['heads'][number],
    ],
  }
}

function stateOf(count: number): PiSyncState {
  const state = emptyPiSyncState()
  for (let index = 0; index < count; index += 1) state.items[`item-${index}`] = item(index)
  return state
}

const turns = async (count: number) => {
  for (let index = 0; index < count; index += 1)
    await new Promise<void>((resolve) => setImmediate(resolve))
}

describe('tracked sync state serialization', () => {
  test('every change the engine makes is saved, and nothing is serialized when none was made', () => {
    const state = stateOf(20)
    const tracked = trackPiSyncState(state)
    const saved = () => tracked.changedChunks()?.join('')
    expect(saved()).toBe(serializePiSyncState(state))
    expect(tracked.changedChunks()).toBeUndefined()

    const changes: ((state: PiSyncState) => void)[] = [
      (s) => (s.items['item-3']!.sha256 = 'sha256:edited'),
      (s) => delete s.items['item-4']!.metadata,
      (s) => (s.items['item-5']!.heads = []),
      (s) => (s.items['item-6']!.copies = [{ entryId: 'e', path: 'c.txt', sha256: 'x' }]),
      // A conflict copy's stat identity is the one thing changed in place.
      (s) => (s.items['item-6']!.copies![0]!.metadata = 'copy-meta'),
      (s) => delete s.items['item-7'],
      (s) => (s.items['item-new'] = item(99)),
      (s) => (s.items['item-7'] = item(7)),
      (s) => (s.cursor = 42),
      (s) => (s.hlc = { wallMs: 1, counter: 2, node: 'n' }),
      (s) => s.superseded.push({ objectId: 'object-1', at: '2026-11-13T00:00:00.000Z' }),
    ]
    for (const change of changes) {
      change(state)
      expect(saved()).toBe(serializePiSyncState(state))
      expect(tracked.changedChunks()).toBeUndefined()
    }
  })

  test('a save after one change serializes that item only', () => {
    const state = stateOf(500)
    const tracked = trackPiSyncState(state)
    tracked.changedChunks()
    const stringify = spyOn(JSON, 'stringify')
    try {
      state.items['item-250']!.size = 1
      tracked.changedChunks()
      const items = stringify.mock.calls.filter(([value]) => (value as SyncedItem)?.itemId)
      expect(items.map(([value]) => (value as SyncedItem).itemId)).toEqual(['item-250'])
    } finally {
      stringify.mockRestore()
    }
  })

  test('a failed write is written again, whole, by the next save', () => {
    const state = stateOf(3)
    const tracked = trackPiSyncState(state)
    tracked.changedChunks()
    tracked.invalidate()
    expect(tracked.changedChunks()?.join('')).toBe(serializePiSyncState(state))
  })

  test('a save that changes most items writes them in one piece; per-item pieces follow between turns', async () => {
    const state = stateOf(1_500)
    const tracked = trackPiSyncState(state)
    const first = tracked.changedChunks()!
    // Header, the items whole, trailer.
    expect(first).toHaveLength(3)
    // Changed after that save, before its piece is made: never served from the old snapshot.
    state.items['item-10']!.sha256 = 'sha256:late'
    await turns(50)
    state.items['item-20']!.sha256 = 'sha256:later'
    const next = tracked.changedChunks()!
    expect(next.length).toBeGreaterThan(3_000)
    expect(next.join('')).toBe(serializePiSyncState(state))
    expect(next.join('')).toContain('sha256:late')
  })

  test('a change made in place inside an item fails the save under tests rather than going unsaved', () => {
    const state = stateOf(3)
    const tracked = trackPiSyncState(state)
    tracked.changedChunks()
    state.items['item-1']!.heads.push(item(5).heads[0]!)
    expect(() => tracked.changedChunks()).toThrow('SYNC_STATE_TRACKING')
  })
})

describe('the production net for changes made in place', () => {
  function productionTracker(state: PiSyncState) {
    const before = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      return trackPiSyncState(state)
    } finally {
      process.env.NODE_ENV = before
    }
  }

  test('a change the snapshots missed is found by the check and written by the next save', async () => {
    const state = stateOf(300)
    const tracked = productionTracker(state)
    tracked.changedChunks()
    state.items['item-7']!.heads.push(item(8).heads[0]!)
    // Missed: nothing in item-7's own fields changed.
    expect(tracked.changedChunks()).toBeUndefined()
    expect(await tracked.verifyPieces()).toBe(1)
    expect(tracked.changedChunks()?.join('')).toBe(serializePiSyncState(state))
    expect(await tracked.verifyPieces()).toBe(0)
  })

  test('changes the snapshots see are left to the save, never counted as drift', async () => {
    const state = stateOf(300)
    const tracked = productionTracker(state)
    tracked.changedChunks()
    state.items['item-3']!.sha256 = 'sha256:edited'
    delete state.items['item-4']
    expect(await tracked.verifyPieces()).toBe(0)
    expect(tracked.changedChunks()?.join('')).toBe(serializePiSyncState(state))
  })
})

describe('chunked durable writes', () => {
  test('text chunks land in order, also when a vectored write comes up short', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pi-sync-chunks-'))
    directories.push(base)
    const path = join(base, 'state.json')
    const chunks = Array.from({ length: 1_300 }, (_, index) => `chunk-${index};`)
    const real = fsp.open
    const open = spyOn(fsp, 'open').mockImplementation((async (
      ...args: Parameters<typeof real>
    ) => {
      const handle = await real(...args)
      const writev = handle.writev.bind(handle)
      let calls = 0
      // The second vectored write stops part way through a chunk.
      handle.writev = (async (buffers: NodeJS.ArrayBufferView[]) => {
        calls += 1
        if (calls !== 2) return writev(buffers)
        const first = buffers[0] as Uint8Array
        const written = await handle.write(first, 0, 3)
        return { bytesWritten: written.bytesWritten, buffers }
      }) as typeof handle.writev
      return handle
    }) as typeof fsp.open)
    try {
      await writeFileDurablyAsync(path, chunks)
    } finally {
      open.mockRestore()
    }
    expect(readFileSync(path, 'utf8')).toBe(chunks.join(''))
  })
})

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  foldSyncItems,
  type SyncHlc,
  type SyncItemState,
  type SyncItemVersion,
} from '@adea-ai/runtime-gateway-protocol/device-sync'

import type { DeviceSyncPull, OpenedSyncEntry } from '../../src/device-sync'
import { createSyncedLibrary, syncedItemsOf, type SyncedSource } from '../../src/synced-library'

const seal = { ckv: 1, nonce: 'bm9uY2U', ciphertext: 'c2VhbA' }
const hlc = (wallMs: number, node = 'dpk_a'): SyncHlc => ({ wallMs, counter: 0, node })
const sha = (n: number) => String(n).padStart(64, '0')
const base = Date.UTC(2026, 10, 1)

let nextId = 0
function put(input: {
  itemId: string
  path: string
  wallMs: number
  author?: string
  parents?: string[]
  contentType?: string
  mtimeMs?: number
}): OpenedSyncEntry {
  nextId += 1
  return {
    entryVersion: 1,
    entryId: `sen_${String(nextId).padStart(6, '0')}`,
    kind: 'put',
    namespace: 'files',
    itemId: input.itemId,
    hlc: hlc(input.wallMs, input.author ?? 'dpk_a'),
    path: input.path,
    objectId: `sob_${nextId}`,
    dataKey: seal,
    plaintextSha256: sha(nextId),
    size: 10 * nextId,
    ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
    ...(input.mtimeMs === undefined ? {} : { mtimeMs: input.mtimeMs }),
    parents: input.parents ?? [],
    authorKeyId: input.author ?? 'dpk_a',
  } as OpenedSyncEntry
}

function remove(itemId: string, parent: string, wallMs: number): OpenedSyncEntry {
  nextId += 1
  return {
    entryVersion: 1,
    entryId: `sen_${String(nextId).padStart(6, '0')}`,
    kind: 'delete',
    namespace: 'files',
    itemId,
    hlc: hlc(wallMs),
    parents: [parent],
    authorKeyId: 'dpk_a',
  } as OpenedSyncEntry
}

function rewrap(
  of: OpenedSyncEntry & { kind: 'put' },
  wallMs: number,
  nonce: string
): OpenedSyncEntry {
  nextId += 1
  return {
    entryVersion: 1,
    entryId: `sen_${String(nextId).padStart(6, '0')}`,
    kind: 'rewrap',
    namespace: 'files',
    itemId: of.itemId,
    hlc: hlc(wallMs),
    objectId: of.objectId,
    dataKey: { ...seal, nonce },
    parents: [],
    authorKeyId: 'dpk_a',
  } as unknown as OpenedSyncEntry
}

function fixture(count: number): OpenedSyncEntry[] {
  const entries: OpenedSyncEntry[] = []
  for (let index = 0; index < count; index += 1)
    entries.push(
      put({
        itemId: `item_${String(index).padStart(5, '0')}`,
        path: `Folder ${index % 50}/file-${String(index).padStart(5, '0')}-${'x'.repeat(10)}.${index % 7 === 0 ? 'md' : 'bin'}`,
        wallMs: base - index * 1000,
        ...(index % 4 === 0 ? { author: 'dpk_b' } : {}),
        ...(index % 3 === 0
          ? { contentType: 'text/markdown' }
          : { contentType: 'application/octet-stream' }),
        ...(index % 5 === 0 ? { mtimeMs: base - index * 997 } : {}),
      })
    )
  return entries
}

function source(initialEntries: readonly OpenedSyncEntry[]) {
  let pending: OpenedSyncEntry[] = [...initialEntries]
  let cursor = initialEntries.length
  const objects: string[] = []
  const value: SyncedSource = {
    async pull() {
      const next = pending
      pending = []
      return {
        entries: next,
        rejected: [],
        cursor,
        waitingForKey: false,
        sealed: [],
      } satisfies DeviceSyncPull
    },
    fold: (all) => foldSyncItems(all),
    async getObject(ref) {
      objects.push(`${ref.objectId}:${ref.dataKey.nonce}`)
      return Uint8Array.of(1, 2, 3)
    },
  }
  return {
    value,
    objects,
    add(added: readonly OpenedSyncEntry[]) {
      cursor += added.length
      pending.push(...added)
    },
  }
}

const restores: (() => void)[] = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

function watchOperations() {
  const parse = spyOn(Date, 'parse')
  const split = spyOn(String.prototype, 'split')
  const freeze = spyOn(Object, 'freeze')
  const restore = () => {
    parse.mockRestore()
    split.mockRestore()
    freeze.mockRestore()
  }
  restores.push(restore)
  return () => {
    const counts = {
      parses: parse.mock.calls.length,
      splits: split.mock.calls.length,
      freezes: freeze.mock.calls.length,
    }
    restore()
    restores.splice(restores.indexOf(restore), 1)
    return counts
  }
}

function oldSplitPath(path: string): { name: string; folder?: string } {
  const parts = path.split('/').filter((part) => part !== '')
  const name = parts.pop() ?? path
  return parts.length ? { name, folder: parts.join('/') } : { name }
}

function oldIsoOf(version: SyncItemVersion) {
  const ms = version.mtimeMs ?? version.hlc.wallMs
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString()
}

function oldViewOf(kind: SyncItemState['namespace'], version: SyncItemVersion, conflict: boolean) {
  const { name, folder } = oldSplitPath(version.path)
  const modifiedAt = oldIsoOf(version)
  const dot = name.lastIndexOf('.')
  const day = modifiedAt.slice(0, 10)
  const displayName = conflict
    ? dot > 0
      ? `${name.slice(0, dot)} (conflict ${day})${name.slice(dot)}`
      : `${name} (conflict ${day})`
    : name
  return Object.freeze({
    id: version.entryId,
    kind,
    name: displayName,
    ...(folder === undefined ? {} : { folder }),
    size: version.size,
    ...(version.contentType === undefined ? {} : { contentType: version.contentType }),
    modifiedAt,
    authorKeyId: version.authorKeyId,
    conflict,
    object: Object.freeze({
      objectId: version.objectId,
      dataKey: version.dataKey,
      plaintextSha256: version.plaintextSha256,
    }),
  })
}

function referenceSyncedItemsOf(states: readonly SyncItemState[]) {
  const items: ReturnType<typeof oldViewOf>[] = []
  for (const state of states) {
    if (state.current) items.push(oldViewOf(state.namespace, state.current, false))
    for (const conflict of state.conflicts) items.push(oldViewOf(state.namespace, conflict, true))
  }
  return items.toSorted(
    (left, right) =>
      Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt) ||
      left.name.localeCompare(right.name) ||
      left.id.localeCompare(right.id)
  )
}

describe('synced library item projections', () => {
  test('projects 5,000 clean paths with one numeric sort and no timestamp parses or splits', () => {
    const states = [...foldSyncItems(fixture(5_000)).values()]
    const finish = watchOperations()
    const items = syncedItemsOf(states)
    const counts = finish()
    expect(items).toHaveLength(5_000)
    expect(counts).toEqual({ parses: 0, splits: 0, freezes: 10_000 })
    expect(
      items.every((item, index) => index === 0 || items[index - 1]!.modifiedAt >= item.modifiedAt)
    ).toBe(true)
    expect(Object.isFrozen(items[0])).toBe(true)
    expect(Object.isFrozen(items[0]!.object)).toBe(true)
  })

  test('matches the previous projection and timestamp ordering across tricky paths, times and ties', () => {
    const paths = [
      'a.txt',
      'Folder/Q3 plan.md',
      'Folder/Sub/Deep/file.bin',
      '/leading.txt',
      'trailing/',
      '/',
      'a//b.txt',
      '///',
      '.hidden',
      'dir/.hidden',
      '',
      'a/b/c',
      'a/b/',
      '//x//y//',
      'Folder/Q3 plan (conflict 2026-11-01).md',
    ]
    const times = [
      0,
      1,
      -1,
      1.9,
      -1.9,
      1000.5,
      -1000.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      base,
      base + 1,
      -5000,
      8_640_000_000_000_000,
      -8_640_000_000_000_000,
    ]
    const namespaces: readonly SyncItemState['namespace'][] = ['files', 'artifacts', 'sessions']
    let seed = 0x12345678
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
    const version = (kind: string): SyncItemVersion => {
      const time = pick(times)
      return {
        entryId: `sen_${kind}_${Math.floor(random() * 1_000_000)}`,
        path: pick(paths),
        objectId: `sob_${Math.floor(random() * 1_000_000)}`,
        dataKey: {
          ckv: 1 + Math.floor(random() * 4),
          nonce: `nonce_${Math.floor(random() * 5)}`,
          ciphertext: `cipher_${Math.floor(random() * 5)}`,
        },
        plaintextSha256: sha(Math.floor(random() * 1000)),
        size: Math.floor(random() * 10_000),
        ...(random() < 0.7
          ? { contentType: pick(['text/markdown', 'image/png', 'application/octet-stream']) }
          : {}),
        ...(random() < 0.75 ? { mtimeMs: time } : {}),
        hlc: hlc(pick(times), pick(['dpk_a', 'dpk_b'])),
        authorKeyId: pick(['dpk_a', 'dpk_b']),
      }
    }
    for (let round = 0; round < 150; round += 1) {
      const states: SyncItemState[] = []
      const stateCount = 1 + Math.floor(random() * 6)
      for (let index = 0; index < stateCount; index += 1) {
        const conflicts = Array.from({ length: Math.floor(random() * 3) }, (_, n) =>
          version(`c${n}`)
        )
        states.push({
          itemId: `item_${round}_${index}`,
          namespace: pick(namespaces),
          ...(random() < 0.8 ? { current: version('w') } : {}),
          conflicts,
          missingParents: [],
        })
      }
      const actual = syncedItemsOf(states)
      const expected = referenceSyncedItemsOf(states)
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
      expect(actual).toEqual(expected)
    }
  })

  test('an unchanged refresh reuses the frozen list without re-projecting or sorting items', async () => {
    const entries = fixture(2_000)
    const feed = source(entries)
    const library = createSyncedLibrary(feed.value)
    const first = await library.refresh()
    expect(first.items).toHaveLength(2_000)

    const finish = watchOperations()
    const again = await library.refresh()
    const counts = finish()
    expect(again.items).toBe(first.items)
    expect(again.items[0]).toBe(first.items[0])
    expect(JSON.stringify(again.items)).toBe(JSON.stringify(first.items))
    expect(counts).toEqual({ parses: 0, splits: 0, freezes: 3 })
    // The reused listing still opens and downloads from its own object reference.
    expect(await library.download(again.items[0]!)).toEqual(Uint8Array.of(1, 2, 3))
    expect(feed.objects.at(-1)).toMatch(/^sob_\d+:bm9uY2U$/)
  })

  test('an incremental refresh reuses unchanged items, updates rewraps and conflicts, and drops deletes', async () => {
    const initial = fixture(300)
    const original = new Map(initial.map((entry) => [entry.itemId, entry as any]))
    const feed = source(initial)
    const library = createSyncedLibrary(feed.value)
    const first = await library.refresh()
    const firstById = new Map(first.items.map((item) => [item.id, item]))
    const untouched = initial[150] as any
    const removed = initial[20] as any
    const rewrapped = initial[10] as any

    const added = put({
      itemId: 'item_new',
      path: 'Folder 0/new.md',
      wallMs: base + 10_000,
      contentType: 'text/markdown',
    })
    const winner = put({
      itemId: 'item_00000',
      path: original.get('item_00000').path,
      wallMs: base + 2000,
      parents: [original.get('item_00000').entryId],
    })
    const otherWinner = put({
      itemId: 'item_00000',
      path: original.get('item_00000').path,
      wallMs: base + 1000,
      parents: [original.get('item_00000').entryId],
    })
    const rewrappedEntry = rewrap(
      rewrapped as OpenedSyncEntry & { kind: 'put' },
      base + 3000,
      'bmV3'
    )
    const deleted = remove('item_00020', removed.entryId, base + 4000)
    const changes = [added, winner, otherWinner, rewrappedEntry, deleted]
    feed.add(changes)

    const finish = watchOperations()
    const next = await library.refresh()
    const counts = finish()
    // Only the four changed/added projections are built (3 frozen objects each), plus list and snapshot metadata.
    expect(counts).toEqual({ parses: 0, splits: 0, freezes: 16 })
    expect(next.items).toHaveLength(301)
    expect(next.items.find((item) => item.id === untouched.entryId)).toBe(
      firstById.get(untouched.entryId)
    )
    expect(next.items.some((item) => item.id === removed.entryId)).toBe(false)
    await expect(library.open({ id: removed.entryId })).rejects.toThrow('SYNCED_ITEM_UNKNOWN')

    const rewrappedListItem = next.items.find((item) => item.id === rewrapped.entryId)
    expect(rewrappedListItem).toBeDefined()
    await library.download(rewrappedListItem!)
    expect(feed.objects.at(-1)).toBe(`${rewrapped.objectId}:bmV3`)

    // The cached incremental view is identical to a fresh library over the whole log.
    const all = [...initial, ...changes]
    const fresh = createSyncedLibrary(source(all).value)
    const freshSnapshot = await fresh.refresh()
    expect(JSON.stringify(next.items)).toBe(JSON.stringify(freshSnapshot.items))
    expect(next.items.find((item) => item.id === winner.entryId)).toMatchObject({
      conflict: false,
    })
    expect(next.items.find((item) => item.id === otherWinner.entryId)).toMatchObject({
      conflict: true,
    })
  })
})

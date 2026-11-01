import { describe, expect, test } from 'bun:test'
import { foldSyncItems, type SyncHlc } from '@adea-ai/runtime-gateway-protocol/device-sync'
import type { DeviceSyncPull, OpenedSyncEntry } from '../../src/device-sync'
import {
  createSyncedLibrary,
  previewKind,
  type SyncedItem,
  type SyncedSource,
} from '../../src/synced-library'

const seal = { ckv: 1, nonce: 'bm9uY2U', ciphertext: 'c2VhbA' }
const hlc = (wallMs: number, node = 'dpk_a'): SyncHlc => ({ wallMs, counter: 0, node })
const sha = (n: number) => String(n).padStart(64, '0')

let counter = 0
function put(input: {
  itemId: string
  path: string
  wallMs: number
  author?: string
  parents?: string[]
  contentType?: string
  mtimeMs?: number
  namespace?: 'files' | 'artifacts' | 'sessions'
}): OpenedSyncEntry {
  counter += 1
  return {
    entryVersion: 1,
    entryId: `sen_${counter}`,
    kind: 'put',
    namespace: input.namespace ?? 'files',
    itemId: input.itemId,
    hlc: hlc(input.wallMs, input.author ?? 'dpk_a'),
    path: input.path,
    objectId: `sob_${counter}`,
    dataKey: seal,
    plaintextSha256: sha(counter),
    size: 10 * counter,
    ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
    ...(input.mtimeMs === undefined ? {} : { mtimeMs: input.mtimeMs }),
    parents: input.parents ?? [],
    authorKeyId: input.author ?? 'dpk_a',
  } as OpenedSyncEntry
}

function remove(itemId: string, parents: string[], wallMs: number): OpenedSyncEntry {
  counter += 1
  return {
    entryVersion: 1,
    entryId: `sen_${counter}`,
    kind: 'delete',
    namespace: 'files',
    itemId,
    hlc: hlc(wallMs),
    parents,
    authorKeyId: 'dpk_a',
  } as OpenedSyncEntry
}

function source(
  pages: Partial<DeviceSyncPull>[],
  objects: Record<string, Uint8Array> | ((objectId: string) => Uint8Array | undefined) = {}
) {
  const asked: number[] = []
  const queue = [...pages]
  const value: SyncedSource = {
    async pull(afterSeq) {
      asked.push(afterSeq)
      const next = queue.shift() ?? {}
      return {
        entries: [],
        rejected: [],
        cursor: afterSeq,
        waitingForKey: false,
        ...next,
      }
    },
    fold: (entries) => foldSyncItems(entries),
    async getObject(ref) {
      const bytes = typeof objects === 'function' ? objects(ref.objectId) : objects[ref.objectId]
      if (!bytes) throw new Error('missing object')
      return bytes
    },
  }
  return { value, asked }
}

describe('synced library', () => {
  test('lists current versions newest first and drops deleted items', async () => {
    const old = put({
      itemId: 'i1',
      path: 'Plans/old.md',
      wallMs: Date.parse('2026-10-01T00:00:00Z'),
    })
    const next = put({
      itemId: 'i2',
      path: 'Plans/Q3 plan.md',
      wallMs: Date.parse('2026-11-01T09:00:00Z'),
      contentType: 'text/markdown',
    })
    const gone = put({ itemId: 'i3', path: 'gone.txt', wallMs: Date.parse('2026-10-15T00:00:00Z') })
    const del = remove('i3', [gone.entryId], Date.parse('2026-10-16T00:00:00Z'))
    const { value } = source([{ entries: [old, next, gone, del], cursor: 4 }])
    const snapshot = await createSyncedLibrary(value).refresh()
    expect(snapshot.items.map((item) => item.name)).toEqual(['Q3 plan.md', 'old.md'])
    expect(snapshot.items[0]).toMatchObject({
      folder: 'Plans',
      kind: 'files',
      conflict: false,
      contentType: 'text/markdown',
      modifiedAt: '2026-11-01T09:00:00.000Z',
    })
    expect(snapshot.waitingForKey).toBe(false)
  })

  test('the author recorded mtime wins over the log clock', async () => {
    const entry = put({
      itemId: 'i1',
      path: 'a.txt',
      wallMs: Date.parse('2026-11-01T00:00:00Z'),
      mtimeMs: Date.parse('2026-09-01T00:00:00Z'),
    })
    const { value } = source([{ entries: [entry], cursor: 1 }])
    const snapshot = await createSyncedLibrary(value).refresh()
    expect(snapshot.items[0]?.modifiedAt).toBe('2026-09-01T00:00:00.000Z')
  })

  test('keeps both versions of a concurrent edit, the loser named as a conflict copy', async () => {
    const base = put({ itemId: 'i1', path: 'Q3 plan.md', wallMs: 1_000 })
    const mac = put({
      itemId: 'i1',
      path: 'Q3 plan.md',
      wallMs: Date.parse('2026-11-01T09:00:00Z'),
      parents: [base.entryId],
      author: 'dpk_mac',
    })
    const mini = put({
      itemId: 'i1',
      path: 'Q3 plan.md',
      wallMs: Date.parse('2026-11-01T08:40:00Z'),
      parents: [base.entryId],
      author: 'dpk_mini',
    })
    const { value } = source([{ entries: [base, mac, mini], cursor: 3 }])
    const snapshot = await createSyncedLibrary(value).refresh()
    expect(snapshot.items.map((item) => [item.name, item.conflict, item.authorKeyId])).toEqual([
      ['Q3 plan.md', false, 'dpk_mac'],
      ['Q3 plan (conflict 2026-11-01).md', true, 'dpk_mini'],
    ])
  })

  test('a refresh reads only what is new and folds it with what was already opened', async () => {
    const first = put({ itemId: 'i1', path: 'a.txt', wallMs: 1_000 })
    const second = put({ itemId: 'i2', path: 'b.txt', wallMs: 2_000 })
    const { value, asked } = source([
      { entries: [first], cursor: 5 },
      { entries: [second], cursor: 9 },
    ])
    const library = createSyncedLibrary(value)
    expect((await library.refresh()).items).toHaveLength(1)
    const again = await library.refresh()
    expect(asked).toEqual([0, 5])
    expect(again.items.map((item) => item.name)).toEqual(['b.txt', 'a.txt'])
  })

  test('says it is waiting for a key and counts refused entries, never listing them', async () => {
    const { value } = source([
      {
        entries: [],
        rejected: [{ seq: 2, entryId: 'sen_x', code: 'SYNC_SIGNATURE_INVALID' }],
        waitingForKey: true,
        cursor: 1,
      },
    ])
    const snapshot = await createSyncedLibrary(value).refresh()
    expect(snapshot).toMatchObject({ items: [], waitingForKey: true, rejected: 1 })
  })

  test('adds who the authors are, which key is this session, and the storage used', async () => {
    const entry = put({ itemId: 'i1', path: 'a.txt', wallMs: 1_000 })
    const { value } = source([{ entries: [entry], cursor: 1 }])
    const withUsage: SyncedSource = {
      ...value,
      usage: async () => ({ usedBytes: 2_400, quotaBytes: 10_000 }),
    }
    const snapshot = await createSyncedLibrary(withUsage, {
      authors: async () => ({ dpk_a: { kind: 'device', deviceId: 'rnr_1' } }),
      selfKeyId: async () => 'spk_me',
    }).refresh()
    expect(snapshot.authors).toEqual({ dpk_a: { kind: 'device', deviceId: 'rnr_1' } })
    expect(snapshot.selfKeyId).toBe('spk_me')
    expect(snapshot.usage).toEqual({ usedBytes: 2_400, quotaBytes: 10_000 })
  })

  test('a failing keyring or usage read never hides the items', async () => {
    const entry = put({ itemId: 'i1', path: 'a.txt', wallMs: 1_000 })
    const { value } = source([{ entries: [entry], cursor: 1 }])
    const snapshot = await createSyncedLibrary(
      { ...value, usage: async () => Promise.reject(new Error('quota unavailable')) },
      {
        authors: async () => Promise.reject(new Error('keyring unavailable')),
        selfKeyId: async () => Promise.reject(new Error('no key')),
      }
    ).refresh()
    expect(snapshot.items).toHaveLength(1)
    expect(snapshot.authors).toEqual({})
    expect(snapshot.selfKeyId).toBeUndefined()
    expect(snapshot.usage).toBeUndefined()
  })

  test('records when each author key last wrote', async () => {
    const a = put({ itemId: 'i1', path: 'a.txt', wallMs: Date.parse('2026-11-01T01:00:00Z') })
    const b = put({
      itemId: 'i2',
      path: 'b.txt',
      wallMs: Date.parse('2026-11-01T02:00:00Z'),
      author: 'dpk_mini',
    })
    const c = put({ itemId: 'i3', path: 'c.txt', wallMs: Date.parse('2026-11-01T03:00:00Z') })
    const { value } = source([{ entries: [a, b, c], cursor: 3 }])
    const snapshot = await createSyncedLibrary(value).refresh()
    expect(snapshot.lastWrite).toEqual({
      dpk_a: '2026-11-01T03:00:00.000Z',
      dpk_mini: '2026-11-01T02:00:00.000Z',
    })
  })
})

const item = (name: string, contentType?: string): SyncedItem => ({
  id: 'sen_1',
  kind: 'files',
  name,
  size: 1,
  ...(contentType === undefined ? {} : { contentType }),
  modifiedAt: '2026-11-01T00:00:00.000Z',
  authorKeyId: 'dpk_a',
  conflict: false,
})

/** A library that has listed one file, and that file as the view sees it. */
async function listedFile(
  path: string,
  contentType: string | undefined,
  objects: (objectId: string) => Uint8Array | undefined
) {
  const entry = put({
    itemId: 'only',
    path,
    wallMs: Date.parse('2026-11-01T00:00:00Z'),
    ...(contentType === undefined ? {} : { contentType }),
  })
  const library = createSyncedLibrary(source([{ entries: [entry], cursor: 1 }], objects).value)
  const [listed] = (await library.refresh()).items
  return { library, listed: listed! }
}

describe('opening an item', () => {
  test('text, Markdown and JSON open as text; unknown types and HTML download', () => {
    expect(previewKind(item('a.md', 'text/markdown'))).toBe('text')
    expect(previewKind(item('a.json', 'application/json'))).toBe('text')
    expect(previewKind(item('notes.txt'))).toBe('text')
    expect(previewKind(item('page.html', 'text/html'))).toBe('download')
    expect(previewKind(item('bundle.zip', 'application/zip'))).toBe('download')
    expect(previewKind(item('data.bin'))).toBe('download')
  })

  test('raster images preview and SVG downloads', () => {
    expect(previewKind(item('a.png', 'image/png'))).toBe('image')
    expect(previewKind(item('a.jpeg'))).toBe('image')
    expect(previewKind(item('logo.svg', 'image/svg+xml'))).toBe('download')
  })

  test('reads the bytes and returns what the view can draw', async () => {
    const bytes = new TextEncoder().encode('## Q3 plan')
    const plan = await listedFile('Q3 plan.md', 'text/markdown', () => bytes)
    expect(await plan.library.open(plan.listed)).toEqual({
      kind: 'text',
      text: '## Q3 plan',
      truncated: false,
    })
    const zip = await listedFile('archive.zip', 'application/zip', () => bytes)
    expect(await zip.library.open(zip.listed)).toMatchObject({
      kind: 'download',
      contentType: 'application/zip',
    })
    expect(await zip.library.download(zip.listed)).toEqual(bytes)
  })

  test('a long text is cut for the preview and says so', async () => {
    const long = new Uint8Array(300 * 1024).fill(97)
    const { library, listed } = await listedFile('big.txt', 'text/plain', () => long)
    const opened = await library.open(listed)
    expect(opened.kind).toBe('text')
    if (opened.kind === 'text') {
      expect(opened.truncated).toBe(true)
      expect(opened.text.length).toBe(256 * 1024)
    }
  })

  test('an item the library never listed does not open', async () => {
    const { library } = await listedFile('a.txt', 'text/plain', () => new Uint8Array(1))
    await expect(library.open(item('a.txt', 'text/plain'))).rejects.toThrow('SYNCED_ITEM_UNKNOWN')
    await expect(library.download(item('a.txt'))).rejects.toThrow('SYNCED_ITEM_UNKNOWN')
  })

  test('a listed item carries no key or object reference to the view', async () => {
    const { listed } = await listedFile('a.txt', 'text/plain', () => new Uint8Array(1))
    expect(Object.keys(listed)).not.toContain('object')
    expect(JSON.stringify(listed)).not.toMatch(/dataKey|objectId/)
  })

  test('a failed download is a failure, not an empty file', async () => {
    const { library, listed } = await listedFile('a.txt', 'text/plain', () => undefined)
    await expect(library.open(listed)).rejects.toThrow('missing object')
  })
})

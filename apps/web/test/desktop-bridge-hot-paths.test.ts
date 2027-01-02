// Correctness, security and operation bounds for the desktop bridge's hot paths: renderer storage
// snapshots/deltas, file-picker result filtering and mail-link classification. These run
// hermetically with a fake window bridge and no shell or browser.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  FILE_CHOOSER_BUSY,
  FILE_CHOOSER_MISSING,
  openExternalUrl,
  pickDesktopFiles,
  startRendererStorageCarryOver,
} from '../src/lib/desktop-bridge'

const ORIGIN = 'http://127.0.0.1:4789'
const PREF_COUNT = 2000
const CATALOG_VALUE = 'catalog'.repeat(50_000)

type StorageAnswer = Record<string, unknown> | null | undefined

function prefKey(index: number): string {
  return `adea:pref:${String(index).padStart(4, '0')}:${index % 7 === 0 ? 'setting' : 'value'}`
}

function prefValue(index: number): string {
  return `value-${index}-${'x'.repeat(80)}`
}

function largeEntries(): Array<[string, string]> {
  const entries: Array<[string, string]> = []
  for (let index = 0; index < PREF_COUNT; index += 1) {
    if (index % 250 === 0) entries.push([`adea:plugin-catalog-${index}:v2`, CATALOG_VALUE])
    entries.push([prefKey(index), prefValue(index)])
    if (index === 10) entries.push(['42', 'integer-key'])
  }
  return entries
}

function referenceEntries(entries: readonly (readonly [string, string])[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (key.startsWith('adea:plugin-catalog-')) continue
    result[key] = value
  }
  return result
}

function referenceDelta(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): { set: Record<string, string>; remove: string[] } | null {
  const set: Record<string, string> = {}
  const remove = Object.keys(before).filter((key) => !Object.hasOwn(after, key))
  for (const [key, value] of Object.entries(after)) if (before[key] !== value) set[key] = value
  return remove.length === 0 && Object.keys(set).length === 0 ? null : { set, remove }
}

function fakeWorld(
  entries: readonly (readonly [string, string])[],
  answer: (args: Record<string, unknown> | undefined) => StorageAnswer
) {
  const values = new Map<string, string>()
  const keys: string[] = []
  for (const [key, value] of entries) {
    if (!values.has(key)) keys[keys.length] = key
    values.set(key, value)
  }
  const storageCounts = { length: 0, key: 0, getItem: 0 }
  const listeners = new Map<string, () => void>()
  const documentListeners = new Map<string, () => void>()
  const calls: Array<Record<string, unknown> | undefined> = []
  let currentAnswer = answer
  const target = {
    localStorage: {
      get length() {
        storageCounts.length += 1
        return keys.length
      },
      key: (index: number) => {
        storageCounts.key += 1
        return keys[index] ?? null
      },
      getItem: (key: string) => {
        storageCounts.getItem += 1
        return values.get(key) ?? null
      },
    },
    location: { origin: ORIGIN },
    addEventListener: (event: string, listener: () => void) => void listeners.set(event, listener),
    removeEventListener: (event: string) => void listeners.delete(event),
    document: {
      visibilityState: 'hidden',
      addEventListener: (event: string, listener: () => void) =>
        void documentListeners.set(event, listener),
      removeEventListener: (event: string) => void documentListeners.delete(event),
    },
    __adeaDesktop: {
      invoke: async (_command: string, args?: Record<string, unknown>) => {
        calls[calls.length] = args
        return currentAnswer(args)
      },
      listen: async () => () => {},
    },
  }
  return {
    target: target as unknown as Window,
    values,
    keys,
    storageCounts,
    listeners,
    documentListeners,
    calls,
    setAnswer(next: (args: Record<string, unknown> | undefined) => StorageAnswer) {
      currentAnswer = next
    },
    resetStorageCounts() {
      storageCounts.length = 0
      storageCounts.key = 0
      storageCounts.getItem = 0
    },
    setEntry(key: string, value: string) {
      if (!values.has(key)) keys[keys.length] = key
      values.set(key, value)
    },
    deleteEntry(key: string) {
      if (!values.delete(key)) return
      const index = keys.indexOf(key)
      if (index >= 0) keys.splice(index, 1)
    },
    orderedEntries(): Array<[string, string]> {
      return keys.map((key) => [key, values.get(key)!])
    },
  }
}

const flush = async () => {
  for (let index = 0; index < 40; index += 1) await Promise.resolve()
}

function installPickerBridge(result: () => Promise<unknown>) {
  globalThis.window = {
    __adeaDesktop: { invoke: result, listen: async () => () => {} },
  } as unknown as Window & typeof globalThis
}

type OperationCounts = {
  objectKeys: number
  objectKeysKeys: number
  objectEntries: number
  objectEntriesEntries: number
  objectHasOwn: number
  arrayFilter: number
  arrayFilterVisits: number
  arrayPush: number
  jsonParse: number
  jsonStringify: number
}

function emptyOperationCounts(): OperationCounts {
  return {
    objectKeys: 0,
    objectKeysKeys: 0,
    objectEntries: 0,
    objectEntriesEntries: 0,
    objectHasOwn: 0,
    arrayFilter: 0,
    arrayFilterVisits: 0,
    arrayPush: 0,
    jsonParse: 0,
    jsonStringify: 0,
  }
}

async function withOperationCounts<T>(run: (counts: OperationCounts) => Promise<T>): Promise<T> {
  const counts = emptyOperationCounts()
  const originalKeys = Object.keys
  const originalEntries = Object.entries
  const originalHasOwn = Object.hasOwn
  const originalFilter = Array.prototype.filter
  const originalPush = Array.prototype.push
  const originalParse = JSON.parse
  const originalStringify = JSON.stringify
  ;(Object as unknown as { keys: typeof Object.keys }).keys = (value: object) => {
    counts.objectKeys += 1
    const keys = originalKeys(value)
    counts.objectKeysKeys += keys.length
    return keys
  }
  ;(Object as unknown as { entries: typeof Object.entries }).entries = (value: object) => {
    counts.objectEntries += 1
    const entries = originalEntries(value)
    counts.objectEntriesEntries += entries.length
    return entries
  }
  ;(Object as unknown as { hasOwn: typeof Object.hasOwn }).hasOwn = (
    value: object,
    key: PropertyKey
  ) => {
    counts.objectHasOwn += 1
    return originalHasOwn(value, key)
  }
  ;(Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>).filter =
    function (this: unknown[], callback: unknown, ...rest: unknown[]) {
      counts.arrayFilter += 1
      const wrapped =
        typeof callback === 'function'
          ? (...args: unknown[]) => {
              counts.arrayFilterVisits += 1
              return (callback as (...inner: unknown[]) => unknown)(...args)
            }
          : callback
      return originalFilter.apply(this, [wrapped, ...rest] as Parameters<typeof originalFilter>)
    }
  ;(Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>).push = function (
    this: unknown[],
    ...items: unknown[]
  ) {
    counts.arrayPush += items.length
    return originalPush.apply(this, items)
  }
  ;(JSON as unknown as { parse: typeof JSON.parse }).parse = ((
    ...args: Parameters<typeof originalParse>
  ) => {
    counts.jsonParse += 1
    return originalParse.apply(JSON, args)
  }) as typeof JSON.parse
  ;(JSON as unknown as { stringify: typeof JSON.stringify }).stringify = ((
    ...args: Parameters<typeof originalStringify>
  ) => {
    counts.jsonStringify += 1
    return originalStringify.apply(JSON, args)
  }) as typeof JSON.stringify
  try {
    return await run(counts)
  } finally {
    ;(Object as unknown as { keys: typeof Object.keys }).keys = originalKeys
    ;(Object as unknown as { entries: typeof Object.entries }).entries = originalEntries
    ;(Object as unknown as { hasOwn: typeof Object.hasOwn }).hasOwn = originalHasOwn
    ;(Array.prototype as unknown as Record<string, unknown>).filter = originalFilter
    ;(Array.prototype as unknown as Record<string, unknown>).push = originalPush
    ;(JSON as unknown as { parse: typeof JSON.parse }).parse = originalParse
    ;(JSON as unknown as { stringify: typeof JSON.stringify }).stringify = originalStringify
  }
}

function assertNoObjectOrArrayScans(counts: OperationCounts) {
  expect(counts.objectKeys).toBe(0)
  expect(counts.objectEntries).toBe(0)
  expect(counts.arrayFilter).toBe(0)
  expect(counts.jsonParse).toBe(0)
  expect(counts.jsonStringify).toBe(0)
}

const originalWindow = (globalThis as { window?: unknown }).window

afterEach(() => {
  ;(globalThis as { window?: unknown }).window = originalWindow
})

describe('desktop bridge renderer storage hot paths', () => {
  test('large snapshots, deltas, reorder fallbacks and resyncs match the reference protocol', async () => {
    const entries = largeEntries()
    const world = fakeWorld(entries, () => ({ wanted: true }))
    let revision = 0
    let resyncNext = false
    world.setAnswer((args) => {
      if (args?.delta && resyncNext) {
        resyncNext = false
        return { wanted: true, resync: true }
      }
      revision += 1
      return { wanted: true, revision: `r${revision}`, delta: 1 }
    })
    globalThis.window = world.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(world.target)
    await flush()

    let expected = referenceEntries(world.orderedEntries())
    expect(world.calls).toHaveLength(1)
    expect(world.calls[0]).toEqual({ origin: ORIGIN, entries: expected })
    expect(Object.keys((world.calls[0] as { entries: object }).entries)).toEqual(
      Object.keys(expected)
    )

    const pagehide = world.listeners.get('pagehide')!
    pagehide()
    await flush()
    expect(world.calls).toHaveLength(1)

    world.setEntry('42', 'integer-updated')
    world.setEntry(prefKey(PREF_COUNT - 1), 'updated-last')
    const beforeValueUpdate = expected
    expected = referenceEntries(world.orderedEntries())
    const valueDelta = referenceDelta(beforeValueUpdate, expected)!
    pagehide()
    await flush()
    expect(world.calls).toHaveLength(2)
    expect(world.calls[1]).toEqual({
      origin: ORIGIN,
      delta: { version: 1, baseRevision: 'r1', ...valueDelta },
    })
    expect(Object.keys((world.calls[1] as { delta: { set: object } }).delta.set)).toEqual(
      Object.keys(valueDelta.set)
    )

    const removedKey = prefKey(5)
    const addedKey = 'adea:new-setting'
    world.deleteEntry(removedKey)
    world.setEntry(addedKey, 'added')
    const beforeStructureUpdate = expected
    expected = referenceEntries(world.orderedEntries())
    const structureDelta = referenceDelta(beforeStructureUpdate, expected)!
    pagehide()
    await flush()
    expect(world.calls).toHaveLength(3)
    expect(world.calls[2]).toEqual({
      origin: ORIGIN,
      delta: { version: 1, baseRevision: 'r2', ...structureDelta },
    })

    // A remove-then-set with the same value changes record order, not the delta; no send until a
    // value changes. The next delta must use the new storage order for the resync snapshot.
    const reorderedKey = prefKey(7)
    world.deleteEntry(reorderedKey)
    world.setEntry(reorderedKey, prefValue(7))
    pagehide()
    await flush()
    expect(world.calls).toHaveLength(3)

    resyncNext = true
    world.setEntry(reorderedKey, 'updated-after-reorder')
    const beforeResync = expected
    expected = referenceEntries(world.orderedEntries())
    const resyncDelta = referenceDelta(beforeResync, expected)!
    pagehide()
    await flush()
    expect(world.calls).toHaveLength(5)
    expect(world.calls[3]).toEqual({
      origin: ORIGIN,
      delta: { version: 1, baseRevision: 'r3', ...resyncDelta },
    })
    expect(world.calls[4]).toEqual({ origin: ORIGIN, entries: expected })
    expect(Object.keys((world.calls[4] as { entries: object }).entries)).toEqual(
      Object.keys(expected)
    )
    for (const call of world.calls) {
      const snapshot = call?.entries as Record<string, string> | undefined
      if (snapshot) {
        expect(Object.keys(snapshot).some((key) => key.startsWith('adea:plugin-catalog-'))).toBe(
          false
        )
      }
    }
  })

  test('a stored __proto__ key is ignored without polluting records or prototypes', async () => {
    const world = fakeWorld(
      [
        ['__proto__', '{"polluted":true}'],
        ['rail', 'wide'],
        ['sound', '1'],
      ],
      () => ({ wanted: true })
    )
    globalThis.window = world.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(world.target)
    await flush()
    expect(world.calls).toHaveLength(1)
    const snapshot = (world.calls[0] as { entries: Record<string, string> }).entries
    expect(snapshot).toEqual({ rail: 'wide', sound: '1' })
    expect(Object.hasOwn(snapshot, '__proto__')).toBe(false)
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype)
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
    world.setEntry('__proto__', 'changed')
    world.listeners.get('pagehide')?.()
    await flush()
    expect(world.calls).toHaveLength(1)
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
    expect(Object.hasOwn(snapshot, '__proto__')).toBe(false)
  })

  test('load and unchanged refresh scan storage once without object-key or array copies', async () => {
    const entries = largeEntries()
    const world = fakeWorld(entries, () => ({ wanted: true, revision: 'r1', delta: 1 }))
    const carried = entries.filter(([key]) => !key.startsWith('adea:plugin-catalog-'))
    globalThis.window = world.target as unknown as Window & typeof globalThis

    const loaded = await withOperationCounts(async (counts) => {
      startRendererStorageCarryOver(world.target)
      await flush()
      return counts
    })
    expect(world.calls).toHaveLength(1)
    expect(world.storageCounts).toEqual({
      length: 1,
      key: entries.length,
      getItem: carried.length,
    })
    assertNoObjectOrArrayScans(loaded)
    expect(loaded.objectHasOwn).toBe(0)
    expect(loaded.arrayPush).toBe(0)

    world.resetStorageCounts()
    const refreshed = await withOperationCounts(async (counts) => {
      world.listeners.get('pagehide')?.()
      await flush()
      return counts
    })
    expect(world.calls).toHaveLength(1)
    expect(world.storageCounts).toEqual({
      length: 1,
      key: entries.length,
      getItem: carried.length,
    })
    assertNoObjectOrArrayScans(refreshed)
    expect(refreshed.objectHasOwn).toBe(0)
    expect(refreshed.arrayPush).toBe(0)
  })

  test('a value update reads storage once without object-key or array copies', async () => {
    const entries = largeEntries()
    const world = fakeWorld(entries, () => ({ wanted: true, revision: 'r1', delta: 1 }))
    const carried = entries.filter(([key]) => !key.startsWith('adea:plugin-catalog-'))
    globalThis.window = world.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(world.target)
    await flush()
    world.resetStorageCounts()
    world.setEntry(prefKey(PREF_COUNT - 1), 'updated')
    let revision = 1
    world.setAnswer(() => ({ wanted: true, revision: `r${++revision}`, delta: 1 }))

    const counts = await withOperationCounts(async (measured) => {
      world.listeners.get('pagehide')?.()
      await flush()
      return measured
    })
    expect(world.calls).toHaveLength(2)
    expect(world.storageCounts).toEqual({
      length: 1,
      key: entries.length,
      getItem: carried.length,
    })
    assertNoObjectOrArrayScans(counts)
    expect(counts.objectHasOwn).toBe(0)
    expect(counts.arrayPush).toBe(0)
  })

  test('a key-shaped change bounds storage scans and avoids object-key or array copies', async () => {
    const entries = largeEntries()
    const world = fakeWorld(entries, () => ({ wanted: true, revision: 'r1', delta: 1 }))
    const carried = entries.filter(([key]) => !key.startsWith('adea:plugin-catalog-'))
    globalThis.window = world.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(world.target)
    await flush()
    world.resetStorageCounts()
    world.deleteEntry(prefKey(5))
    world.setEntry('adea:new-setting', 'added')
    let revision = 1
    world.setAnswer(() => ({ wanted: true, revision: `r${++revision}`, delta: 1 }))

    const counts = await withOperationCounts(async (measured) => {
      world.listeners.get('pagehide')?.()
      await flush()
      return measured
    })
    expect(world.calls).toHaveLength(2)
    expect(world.storageCounts.length).toBeLessThanOrEqual(2)
    expect(world.storageCounts.key).toBeLessThanOrEqual(entries.length * 2)
    expect(world.storageCounts.getItem).toBeLessThanOrEqual(carried.length * 2)
    assertNoObjectOrArrayScans(counts)
    expect(counts.arrayPush).toBe(1)
  })

  test('a refused later snapshot disposes listeners and stops scanning', async () => {
    const entries = largeEntries()
    const world = fakeWorld(entries, () => ({ wanted: true, revision: 'r1', delta: 1 }))
    globalThis.window = world.target as unknown as Window & typeof globalThis
    startRendererStorageCarryOver(world.target)
    await flush()
    expect(world.listeners.size).toBe(1)
    expect(world.documentListeners.size).toBe(1)

    world.resetStorageCounts()
    world.setEntry(prefKey(0), 'changed-before-dispose')
    world.setAnswer(() => ({ wanted: false }))
    const counts = await withOperationCounts(async (measured) => {
      world.listeners.get('pagehide')?.()
      await flush()
      return measured
    })
    expect(world.calls).toHaveLength(2)
    expect(world.listeners.size).toBe(0)
    expect(world.documentListeners.size).toBe(0)
    expect(world.storageCounts.length).toBe(1)
    expect(world.storageCounts.key).toBe(entries.length)
    expect(world.storageCounts.getItem).toBe(
      entries.filter(([key]) => !key.startsWith('adea:plugin-catalog-')).length
    )
    assertNoObjectOrArrayScans(counts)
    expect(counts.arrayPush).toBe(0)
  })
})

describe('desktop bridge picker and link hot paths', () => {
  test('pickDesktopFiles filters a large result list in order without Array.filter', async () => {
    const paths = Array.from({ length: 5000 }, (_, index) =>
      index % 5 === 0 ? `relative/${index}.png` : index % 17 === 0 ? '' : `/tmp/pick-${index}.png`
    )
    const expected = paths.filter((path) => path.startsWith('/'))
    let seenCommand: string | undefined
    let seenArgs: Record<string, unknown> | undefined
    const target = {
      __adeaDesktop: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          seenCommand = command
          seenArgs = args
          return { paths }
        },
        listen: async () => () => {},
      },
    }
    globalThis.window = target as unknown as Window & typeof globalThis
    const measured = await withOperationCounts(async (counts) => {
      const picked = await pickDesktopFiles({ startingFolder: '/tmp/start' })
      return { picked, counts }
    })
    expect(seenCommand).toBe('desktop_file_pick')
    expect(seenArgs).toEqual({ startingFolder: '/tmp/start' })
    expect(measured.picked).toEqual(expected)
    expect(measured.counts.arrayFilter).toBe(0)
    expect(measured.counts.arrayFilterVisits).toBe(0)
    expect(measured.counts.arrayPush).toBe(expected.length)
    expect(measured.counts.objectKeys).toBe(0)
    expect(measured.counts.objectEntries).toBe(0)
    expect(measured.counts.jsonParse).toBe(0)
    expect(measured.counts.jsonStringify).toBe(0)
  })

  test('pickDesktopFiles keeps its error and fallback semantics', async () => {
    installPickerBridge(async () => ({ paths: ['/a', 'relative', 42, '/b'] }))
    expect(await pickDesktopFiles()).toEqual(['/a', '/b'])
    installPickerBridge(async () => ({ paths: [] }))
    expect(await pickDesktopFiles()).toEqual([])
    installPickerBridge(async () => ({ chooserMissing: true }))
    await expect(pickDesktopFiles()).rejects.toThrow(FILE_CHOOSER_MISSING)
    installPickerBridge(async () => ({ chooserBusy: true }))
    await expect(pickDesktopFiles()).rejects.toThrow(FILE_CHOOSER_BUSY)
    installPickerBridge(async () => {
      throw new Error('unknown command')
    })
    expect(await pickDesktopFiles()).toEqual([])
    globalThis.window = {} as unknown as Window & typeof globalThis
    expect(await pickDesktopFiles()).toEqual([])
  })

  test('mail prefix detection stays exact for ASCII case and non-ASCII lookalikes', async () => {
    const opened: string[] = []
    const activation = { isActive: false }
    let now = 10_000
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        __adeaDesktop: {
          invoke: async (_: string, args: { url: string }) => opened.push(args.url),
        },
      },
    })
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: activation })
    try {
      await openExternalUrl('mailto')
      await openExternalUrl('ma\u0131lto:ada@example.com')
      await expect(openExternalUrl('mailto:ada@example.com')).rejects.toThrow(
        'a mail link opens once for each click'
      )
      expect(opened).toEqual(['mailto', 'ma\u0131lto:ada@example.com'])
      activation.isActive = true
      now = 20_000
      await openExternalUrl('MAILTO:ada@example.com')
      await expect(openExternalUrl('MailTo:ada@example.com')).rejects.toThrow(
        'a mail link opens once for each click'
      )
      expect(opened.at(-1)).toBe('MAILTO:ada@example.com')
    } finally {
      clock.mockRestore()
      Reflect.deleteProperty(navigator, 'userActivation')
    }
  })
})

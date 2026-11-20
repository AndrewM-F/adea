import { describe, expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'

import { keyedRows } from '../../src/keyed-rows'

type Row = Readonly<{ id: string; version: number; label: string }>

const row = (id: string, label: string, version = 1): Row => ({ id, label, version })

describe('keyedRows', () => {
  test('keeps row identity across fresh list objects and pushes updates through the accessor', () => {
    // The writes happen outside the root, as an app's do (a handler, a fetch).
    const [list, setList] = createSignal<readonly Row[]>([row('a', 'first'), row('b', 'second')])
    const { rows, dispose } = createRoot((disposeRoot) => ({
      rows: keyedRows(list, (item) => item.id),
      dispose: disposeRoot,
    }))

    const [a, b] = rows()
    // A refetch returns brand-new objects for the same ids.
    setList([row('a', 'first-updated'), row('b', 'second')])
    flush()

    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toBe(a)
    expect(rows()[1]).toBe(b)
    expect(rows()[0]!.item().label).toBe('first-updated')
    expect(rows()[1]!.item().label).toBe('second')
    dispose()
  })

  test('drops removed keys, appends new keys, and keeps survivors stable', () => {
    // The writes happen outside the root, as an app's do (a handler, a fetch).
    const [list, setList] = createSignal<readonly Row[]>([row('a', 'first'), row('b', 'second')])
    const { rows, dispose } = createRoot((disposeRoot) => ({
      rows: keyedRows(list, (item) => item.id),
      dispose: disposeRoot,
    }))
    const [a, b] = rows()

    setList([row('b', 'second'), row('c', 'third')])

    flush()
    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toBe(b)
    expect(rows()[1]).not.toBe(a)
    expect(rows()[1]!.item().id).toBe('c')
    dispose()
  })

  test('honours the equality comparator and skips unchanged versions', () => {
    // The writes happen outside the root, as an app's do (a handler, a fetch).
    const [list, setList] = createSignal<readonly Row[]>([row('a', 'first')])
    const { rows, dispose } = createRoot((disposeRoot) => ({
      rows: keyedRows(
        list,
        (item) => item.id,
        (previous, next) => previous.version === next.version
      ),
      dispose: disposeRoot,
    }))

    setList([row('a', 'first-renamed')])

    flush()
    // Same version: the accessor keeps serving the previous item.
    expect(rows()[0]!.item().label).toBe('first')

    setList([row('a', 'first-renamed', 2)])

    flush()
    expect(rows()[0]!.item().label).toBe('first-renamed')
    dispose()
  })

  test('moves existing rows on reorder without recreating them', () => {
    // The writes happen outside the root, as an app's do (a handler, a fetch).
    const [list, setList] = createSignal<readonly Row[]>([row('a', 'first'), row('b', 'second')])
    const { rows, dispose } = createRoot((disposeRoot) => ({
      rows: keyedRows(list, (item) => item.id),
      dispose: disposeRoot,
    }))
    const [a, b] = rows()

    setList([row('b', 'second'), row('a', 'first')])

    flush()
    expect(rows()).toEqual([b, a])
    dispose()
  })

  test('lets removed rows and the items they showed be collected while the list lives', () => {
    // A transcript that stays open: every update adds a row and the oldest leaves.
    const removed: WeakRef<Row>[] = []
    let current = 0
    const [list, setList] = createSignal<readonly Row[]>([row('m0', 'first')])
    const { rows, dispose } = createRoot((disposeRoot) => ({
      rows: keyedRows(list, (item) => item.id),
      dispose: disposeRoot,
    }))
    for (let index = 1; index <= 200; index++) {
      const leaving = list()[0]!
      removed.push(new WeakRef(leaving))
      setList([...list().slice(-2), row(`m${index}`, `message ${index}`)])
      flush()
      void rows()
    }
    current = rows().length
    Bun.gc(true)
    expect(current).toBe(3)
    // The last few left recently enough to still sit in a list Solid holds, and the collector
    // scans the stack conservatively, so a stray one or two may survive; a leak keeps all 195.
    expect(removed.slice(0, -5).filter((ref) => ref.deref() !== undefined).length).toBeLessThan(10)
    dispose()
  })
})

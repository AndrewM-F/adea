import { expect, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { createTranscriptWindow } from '../../src/transcript-window'

const rows = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => ({ id: `m${from + index}` }))
const ids = (list: readonly { id: string }[]) => list.map(({ id }) => id)

function windowOver(initial: readonly { id: string }[]) {
  return createRoot((dispose) => {
    const [list, setList] = createSignal<readonly { id: string }[]>(initial)
    const window = createTranscriptWindow(list, (row) => row.id, { initial: 3, chunk: 2 })
    return { window, setList, dispose }
  })
}

test('mounts only the newest rows of a long transcript', () => {
  const { window, dispose } = windowOver(rows(0, 10))
  expect(ids(window.shown())).toEqual(['m7', 'm8', 'm9'])
  expect(window.hidden()).toBe(7)
  dispose()
})

test('keeps the mounted rows when messages arrive at the bottom', () => {
  const { window, setList, dispose } = windowOver(rows(0, 10))
  setList(rows(0, 12))
  flush()
  expect(ids(window.shown())).toEqual(['m7', 'm8', 'm9', 'm10', 'm11'])
  dispose()
})

test('reveals older loaded rows a chunk at a time, then reports none left', () => {
  const { window, dispose } = windowOver(rows(0, 6))
  expect(window.reveal()).toBe(true)
  flush()
  expect(ids(window.shown())).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  expect(window.reveal()).toBe(true)
  flush()
  expect(window.hidden()).toBe(0)
  expect(window.reveal()).toBe(false)
  dispose()
})

test('an older page lands above the window unmounted', () => {
  const { window, setList, dispose } = windowOver(rows(10, 13))
  expect(window.hidden()).toBe(0)
  setList(rows(0, 13))
  flush()
  expect(ids(window.shown())).toEqual(['m10', 'm11', 'm12'])
  expect(window.hidden()).toBe(10)
  dispose()
})

test('reveals down to a row something needs, and only when it is hidden', () => {
  const { window, dispose } = windowOver(rows(0, 10))
  window.revealTo('m4')
  flush()
  expect(ids(window.shown())[0]).toBe('m4')
  window.revealTo('m8')
  flush()
  expect(ids(window.shown())[0]).toBe('m4')
  window.revealTo('missing')
  flush()
  expect(ids(window.shown())[0]).toBe('m4')
  dispose()
})

test('restarts at the newest rows, or at a remembered count', () => {
  const { window, setList, dispose } = windowOver(rows(0, 10))
  window.reveal()
  flush()
  window.restart()
  flush()
  expect(ids(window.shown())).toEqual(['m7', 'm8', 'm9'])
  // A switch replaces the history and restarts the window in one flush.
  window.restart(6)
  setList(rows(0, 20))
  flush()
  expect(window.shown().length).toBe(6)
  expect(ids(window.shown())[0]).toBe('m14')
  dispose()
})

test('starts again at the newest rows when the pinned row leaves the list', () => {
  const { window, setList, dispose } = windowOver(rows(0, 10))
  window.reveal()
  flush()
  setList(rows(50, 60))
  flush()
  expect(ids(window.shown())).toEqual(['m57', 'm58', 'm59'])
  setList(rows(50, 61))
  flush()
  expect(ids(window.shown())).toEqual(['m57', 'm58', 'm59', 'm60'])
  dispose()
})

test('keeps first-occurrence lookup for duplicate pinned ids by default', () => {
  const { window, setList, dispose } = windowOver(rows(0, 10))
  expect(window.hidden()).toBe(7)
  const duplicate = rows(0, 10).map((row, index) => (index === 2 ? { id: 'm7' } : row))
  setList(duplicate)
  flush()
  expect(window.hidden()).toBe(2)
  expect(ids(window.shown())[0]).toBe('m7')
  dispose()
})

test('slides with a followed conversation, a chunk at a time', () => {
  const { window, setList, dispose } = windowOver(rows(0, 10))
  // Within a chunk of slack the mounted rows stay put.
  setList(rows(0, 12))
  flush()
  window.follow()
  flush()
  expect(ids(window.shown())).toEqual(['m7', 'm8', 'm9', 'm10', 'm11'])
  // One more arrival passes the slack: back to the newest rows.
  setList(rows(0, 13))
  flush()
  window.follow()
  flush()
  expect(ids(window.shown())).toEqual(['m10', 'm11', 'm12'])
  // A long session in one conversation keeps the window bounded.
  for (let end = 14; end <= 500; end++) {
    setList(rows(0, end))
    flush()
    window.follow()
    flush()
    expect(window.shown().length).toBeLessThanOrEqual(5)
  }
  // The unmounted rows are still loaded and can be revealed again.
  expect(window.hidden()).toBeGreaterThan(490)
  expect(window.reveal()).toBe(true)
  dispose()
})

test('a place far up a long transcript mounts first, then the rows below it a chunk at a time', () => {
  const { window, setList, dispose } = windowOver(rows(0, 20))
  window.restart(8, 3)
  flush()
  expect(ids(window.shown())).toEqual(['m12', 'm13', 'm14'])
  expect(window.hidden()).toBe(12)
  // A message that arrives meanwhile waits below with the rest.
  setList(rows(0, 21))
  window.fill()
  flush()
  expect(ids(window.shown())).toEqual(['m12', 'm13', 'm14', 'm15', 'm16', 'm17'])
  expect(window.filling()).toBeGreaterThan(0)
  window.fill()
  window.fill()
  flush()
  expect(ids(window.shown()).at(-1)).toBe('m20')
  expect(window.shown()).toHaveLength(9)
  expect(window.filling()).toBe(0)
  dispose()
})

test('a row something needs is mounted though it still waits below', () => {
  const { window, dispose } = windowOver(rows(0, 20))
  window.restart(8, 3)
  flush()
  window.revealTo('m18')
  flush()
  expect(ids(window.shown())).toContain('m18')
  expect(window.filling()).toBe(0)
  dispose()
})

test('keeps the pinned row near its last position instead of rescanning loaded history', () => {
  let idCalls = 0
  const initial = rows(0, 2000)
  const {
    window: view,
    setList: setRows,
    dispose,
  } = createRoot((disposeRoot) => {
    const [list, setList] = createSignal<readonly { id: string }[]>(initial)
    const window = createTranscriptWindow(
      list,
      (row) => {
        idCalls += 1
        return row.id
      },
      { initial: 24, chunk: 20, uniqueIds: true }
    )
    return { window, setList, dispose: disposeRoot }
  })
  try {
    view.shown()
    view.hidden()
    idCalls = 0
    for (let update = 0; update < 100; update++) {
      setRows(initial.slice())
      flush()
      view.hidden()
      view.shown()
    }
    expect(view.hidden()).toBe(1976)
    expect(idCalls).toBeLessThanOrEqual(200)

    let current = initial
    idCalls = 0
    for (let update = 0; update < 100; update++) {
      current = [...current, { id: `a${update}` }]
      setRows(current)
      flush()
      view.hidden()
      view.shown()
      view.follow()
    }
    flush()
    expect(view.shown().at(-1)?.id).toBe(current.at(-1)?.id)
    expect(view.hidden()).toBeGreaterThanOrEqual(current.length - (24 + 20))
    expect(view.shown().length).toBeLessThanOrEqual(24 + 20)
    expect(idCalls).toBeLessThanOrEqual(300)

    const pinned = view.shown()[0]!.id
    idCalls = 0
    for (let page = 0; page < 10; page++) {
      current = [...rows(10_000 + page * 100, 10_000 + (page + 1) * 100), ...current]
      setRows(current)
      flush()
      view.hidden()
      view.shown()
    }
    expect(view.shown()[0]?.id).toBe(pinned)
    expect(idCalls).toBeLessThanOrEqual(10 * 250)
  } finally {
    dispose()
  }
})

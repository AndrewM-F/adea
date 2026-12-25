import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { createRoot, createSignal, flush, onCleanup } from 'solid-js'

import { startWhenIdle, whileLoaded } from '../../src/load-when-idle'

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
}

test('waits until it is wanted, loads once and ends with its component', async () => {
  const [wanted, setWanted] = createSignal(false)
  let loads = 0
  let starts = 0
  let ended = 0
  const dispose = createRoot((end) => {
    startWhenIdle({
      wanted,
      load: async () => void (loads += 1),
      start: () => {
        starts += 1
        onCleanup(() => (ended += 1))
      },
    })
    return end
  })
  flush()
  jest.advanceTimersByTime(5_000)
  await settle()
  expect(loads).toBe(0)

  for (const next of [true, false, true]) {
    setWanted(next)
    flush()
    jest.advanceTimersByTime(1)
    await settle()
  }
  expect([loads, starts, ended]).toEqual([1, 1, 0])

  dispose()
  flush()
  expect(ended).toBe(1)
})

test('a component that closed while the code loaded starts nothing', async () => {
  const gate = Promise.withResolvers<void>()
  let starts = 0
  const dispose = createRoot((end) => {
    startWhenIdle({ wanted: () => true, load: () => gate.promise, start: () => (starts += 1) })
    return end
  })
  flush()
  jest.advanceTimersByTime(1)
  dispose()
  flush()
  gate.resolve()
  await settle()
  expect(starts).toBe(0)
})

test('a failed load is tried again, and stopping ends what was started', async () => {
  let loads = 0
  let stopped = 0
  const stop = whileLoaded(
    async () => {
      loads += 1
      if (loads === 1) throw new Error('offline')
    },
    () => () => (stopped += 1)
  )
  await settle()
  expect(loads).toBe(1)
  jest.advanceTimersByTime(30_000)
  await settle()
  expect(loads).toBe(2)
  stop()
  expect(stopped).toBe(1)
})

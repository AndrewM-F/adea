import { expect, test } from 'bun:test'
import { openRestoredWithRetry } from '../src/lib/desktop-workspace-session'

const noWait = async () => undefined

test('a cloud open that fell back to local is tried again, then stops once it opens', async () => {
  let opens = 0
  let local = true
  const waits: number[] = []
  await openRestoredWithRetry({
    open: async () => {
      opens++
      if (opens === 2) local = false
    },
    stillLocal: () => local,
    isCurrent: () => true,
    wait: async (ms) => {
      waits.push(ms)
    },
  })
  expect(opens).toBe(2)
  expect(waits).toEqual([2_000])
})

test('a cloud open that keeps failing is tried a bounded number of times', async () => {
  let opens = 0
  await openRestoredWithRetry({
    open: async () => {
      opens++
    },
    stillLocal: () => true,
    isCurrent: () => true,
    delaysMs: [1, 2],
    wait: noWait,
  })
  expect(opens).toBe(3)
})

test('no retry once the open succeeded, the restore was deferred, or the request was superseded', async () => {
  for (const state of [
    { stillLocal: false, current: true },
    { stillLocal: true, current: false },
  ]) {
    let opens = 0
    await openRestoredWithRetry({
      open: async () => {
        opens++
      },
      stillLocal: () => state.stillLocal,
      isCurrent: () => state.current,
      wait: noWait,
    })
    expect(opens).toBe(1)
  }
})

test('a sign-out during the backoff stops the retry before it opens again', async () => {
  let opens = 0
  let current = true
  await openRestoredWithRetry({
    open: async () => {
      opens++
    },
    stillLocal: () => true,
    isCurrent: () => current,
    wait: async () => {
      current = false
    },
  })
  expect(opens).toBe(1)
})

test('a cloud open that kept failing is tried again once the connection is back', async () => {
  let opens = 0
  let online = false
  let reconnects = 0
  await openRestoredWithRetry({
    open: async () => {
      opens++
    },
    stillLocal: () => !online,
    isCurrent: () => true,
    delaysMs: [1, 2],
    wait: noWait,
    reconnected: async () => {
      reconnects++
      online = reconnects === 3
    },
  })
  expect(reconnects).toBe(3)
  expect(opens).toBe(5)
})

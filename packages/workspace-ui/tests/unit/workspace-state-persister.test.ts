import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'

import { createWorkspaceStatePersister } from '../../src/workspace-state-persister'

// Timers run on a fake clock the tests move, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

type PersistedState = Record<string, unknown>

function createRecorder() {
  const writes: PersistedState[] = []
  return {
    writes,
    write: (state: PersistedState) => void writes.push(state),
  }
}

const sleep = (ms: number) => jest.advanceTimersByTimeAsync(ms)

describe('workspace state persister', () => {
  test('coalesces a burst of changes into one trailing write of the latest state', async () => {
    const recorder = createRecorder()
    const persister = createWorkspaceStatePersister(recorder.write, 20)

    persister.save({ change: 1 })
    persister.save({ change: 2 })
    persister.save({ change: 3 })
    await sleep(60)

    expect(recorder.writes).toEqual([{ change: 3 }])
  })

  test('flush writes pending state immediately and cancels the scheduled write', async () => {
    const recorder = createRecorder()
    const persister = createWorkspaceStatePersister(recorder.write, 20)

    persister.save({ change: 1 })
    persister.flush()
    await sleep(60)

    expect(recorder.writes).toEqual([{ change: 1 }])
  })

  test('steady typing is written while it goes on, not only after it stops', async () => {
    const recorder = createRecorder()
    const persister = createWorkspaceStatePersister(recorder.write, 300, 2_000)

    for (let change = 1; change <= 50; change += 1) {
      persister.save({ change })
      await sleep(100)
    }

    // Five seconds without a pause: a crash now loses at most the last two.
    expect(recorder.writes.length).toBeGreaterThanOrEqual(2)
    expect(recorder.writes.length).toBeLessThanOrEqual(4)
    expect(recorder.writes.at(-1)!.change).toBeGreaterThan(30)
  })

  test('flush without pending state is a no-op', () => {
    const recorder = createRecorder()
    const persister = createWorkspaceStatePersister(recorder.write, 20)

    expect(() => persister.flush()).not.toThrow()
    expect(recorder.writes).toEqual([])
  })

  test('writes scheduled before a flush do not fire twice', async () => {
    const recorder = createRecorder()
    const persister = createWorkspaceStatePersister(recorder.write, 20)

    persister.save({ change: 1 })
    persister.flush()
    persister.save({ change: 2 })
    await sleep(60)

    expect(recorder.writes).toEqual([{ change: 1 }, { change: 2 }])
  })
})

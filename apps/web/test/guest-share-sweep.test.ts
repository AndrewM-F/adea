// The scheduled guest link sweep (adea#409, threat model F1): passes until a batch comes back short,
// bounded per run, and one request scope whose database client closes with it.
import { afterEach, describe, expect, mock, test } from 'bun:test'

mock.module('server-only', () => ({}))

process.env.DATABASE_URL ??= 'postgresql://app:secret@127.0.0.1:1/adea'

const opened: Array<{ closes: number }> = []
const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createDatabase: () => {
    const record = { closes: 0 }
    opened.push(record)
    return {
      client: {},
      db: { record },
      close: async () => {
        record.closes += 1
      },
    }
  },
}))

const { GUEST_SHARE_SWEEP_BATCH } = actualDb
const { GUEST_SHARE_SWEEP_MAX_PASSES, runGuestShareSweep, runScheduledGuestShareSweep } =
  await import('../src/server/guest-share-sweep')

const quiet = { expired: 0, feedback: 0, deleted: 0, events: 0 }

afterEach(() => {
  opened.length = 0
})

describe('runGuestShareSweep', () => {
  test('stops after the first pass that leaves every batch short', async () => {
    const passes = [
      { expired: GUEST_SHARE_SWEEP_BATCH, feedback: 3, deleted: 0, events: 0 },
      { expired: 4, feedback: 0, deleted: GUEST_SHARE_SWEEP_BATCH, events: 0 },
      { expired: 0, feedback: 0, deleted: 7, events: 0 },
      { expired: 99, feedback: 99, deleted: 99, events: 0 },
    ]
    const now = new Date('2026-12-18T10:17:00.000Z')
    const seen: Date[] = []
    const run = await runGuestShareSweep(
      async (at) => {
        seen.push(at)
        return passes.shift()!
      },
      { now }
    )
    expect(run).toEqual({
      expired: GUEST_SHARE_SWEEP_BATCH + 4,
      feedback: 3,
      deleted: GUEST_SHARE_SWEEP_BATCH + 7,
      events: 0,
      passes: 3,
      complete: true,
    })
    // Every pass judges expiry against the same instant.
    expect(seen).toEqual([now, now, now])
  })

  test('a run with nothing to do makes one pass and changes nothing', async () => {
    let calls = 0
    const run = await runGuestShareSweep(async () => {
      calls += 1
      return quiet
    })
    expect(calls).toBe(1)
    expect(run).toEqual({ ...quiet, passes: 1, complete: true })
  })

  test('a backlog larger than the pass limit waits for the next run', async () => {
    let calls = 0
    const run = await runGuestShareSweep(async () => {
      calls += 1
      return { expired: 0, feedback: GUEST_SHARE_SWEEP_BATCH, deleted: 0, events: 0 }
    })
    expect(calls).toBe(GUEST_SHARE_SWEEP_MAX_PASSES)
    expect(run.complete).toBe(false)
    expect(run.feedback).toBe(GUEST_SHARE_SWEEP_BATCH * GUEST_SHARE_SWEEP_MAX_PASSES)
  })
})

describe('runScheduledGuestShareSweep', () => {
  test('sweeps with one client and closes it with the run, logging counts only', async () => {
    const databases: unknown[] = []
    const logged: string[] = []
    const info = console.info
    console.info = (line: string) => void logged.push(line)
    try {
      const run = await runScheduledGuestShareSweep((async (database: unknown) => {
        databases.push(database)
        return databases.length === 1
          ? { expired: GUEST_SHARE_SWEEP_BATCH, feedback: 0, deleted: 0, events: 0 }
          : { expired: 1, feedback: 0, deleted: 0, events: 0 }
      }) as never)
      expect(run).toMatchObject({ expired: GUEST_SHARE_SWEEP_BATCH + 1, passes: 2 })
    } finally {
      console.info = info
    }
    expect(opened).toHaveLength(1)
    expect(databases).toEqual([{ record: opened[0] }, { record: opened[0] }])
    expect(opened[0]!.closes).toBe(1)
    expect(logged.map((line) => JSON.parse(line))).toEqual([
      {
        event: 'guest_share_sweep',
        expired: GUEST_SHARE_SWEEP_BATCH + 1,
        feedback: 0,
        deleted: 0,
        events: 0,
        passes: 2,
        complete: true,
      },
    ])
  })

  test('a failing sweep is logged and rethrown, and the client still closes', async () => {
    const errors: string[] = []
    const error = console.error
    console.error = (line: string) => void errors.push(line)
    try {
      await expect(
        runScheduledGuestShareSweep((async () => {
          throw new Error('database unavailable')
        }) as never)
      ).rejects.toThrow('database unavailable')
    } finally {
      console.error = error
    }
    expect(JSON.parse(errors[0]!)).toEqual({
      event: 'guest_share_sweep_failure',
      message: 'database unavailable',
    })
    expect(opened[0]?.closes ?? 1).toBe(1)
  })
})

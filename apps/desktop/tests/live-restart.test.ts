import { describe, expect, test } from 'bun:test'

import { createRestartPolicy, describeExit } from '../scripts/live-restart.mjs'

function clock(start = 0) {
  let now = start
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

describe('developer app restarts', () => {
  test('a crash restarts after a pause that doubles up to the cap', () => {
    const time = clock()
    const policy = createRestartPolicy({ now: time.now, baseMs: 1000, maxMs: 4000, maxCrashes: 10 })
    const waits = []
    for (let i = 0; i < 4; i++) {
      policy.started()
      time.advance(1000)
      waits.push(policy.crashed())
    }
    expect(waits).toEqual([1000, 2000, 4000, 4000])
  })

  test('a child that ran for a while before it crashed starts again at once', () => {
    const time = clock()
    const policy = createRestartPolicy({ now: time.now, baseMs: 1000, healthyMs: 60_000 })
    policy.started()
    time.advance(10)
    expect(policy.crashed()).toBe(1000)
    policy.started()
    time.advance(10)
    expect(policy.crashed()).toBe(2000)
    // 48 minutes of use, then an out-of-memory abort: not a crash loop.
    policy.started()
    time.advance(48 * 60_000)
    expect(policy.crashed()).toBe(1000)
  })

  test('gives up on a crash loop, and forgets crashes outside the window', () => {
    const time = clock()
    const policy = createRestartPolicy({ now: time.now, maxCrashes: 3, windowMs: 60_000 })
    for (let i = 0; i < 3; i++) {
      policy.started()
      time.advance(100)
      expect(policy.crashed()).toBeNumber()
    }
    policy.started()
    time.advance(100)
    expect(policy.crashed()).toBeUndefined()
    expect(policy.recentCrashes()).toBe(4)

    time.advance(120_000)
    expect(policy.recentCrashes()).toBe(0)
    policy.started()
    time.advance(100)
    expect(policy.crashed()).toBeNumber()
  })

  test('names how a child ended', () => {
    expect(describeExit(134, null)).toBe('exit 134, aborted (often out of memory)')
    expect(describeExit(1, null)).toBe('exit 1')
    expect(describeExit(null, 'SIGKILL')).toBe('killed by SIGKILL')
  })
})

import { describe, expect, test } from 'bun:test'

import { createSyncRateLimiter, SYNC_RATE_LIMIT } from '../src/server/device-sync-rate-limit'

describe('device-sync rate budget', () => {
  test('each account gets its own budget per window; the next window starts fresh', () => {
    const limiter = createSyncRateLimiter({ limit: 3, windowMs: 60_000 })
    const at = 1_000_000
    expect([1, 2, 3, 4].map(() => limiter.take('user:a', at).allowed)).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(limiter.take('user:a', at + 15_000)).toEqual({ allowed: false, retryAfterSeconds: 45 })
    // Another account in the same workspace is not affected.
    expect(limiter.take('user:b', at + 15_000).allowed).toBe(true)
    expect(limiter.take('user:a', at + 60_000).allowed).toBe(true)
  })

  test('the default budget covers a first sync of hundreds of files a minute', () => {
    const limiter = createSyncRateLimiter()
    let allowed = 0
    for (let call = 0; call < SYNC_RATE_LIMIT + 10; call++)
      if (limiter.take('user:a', 5_000).allowed) allowed++
    expect(allowed).toBe(SYNC_RATE_LIMIT)
    expect(SYNC_RATE_LIMIT / 3).toBeGreaterThanOrEqual(400)
  })
})

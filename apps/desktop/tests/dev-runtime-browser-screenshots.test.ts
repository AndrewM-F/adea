// The screenshot store's retention: an expired capture leaves the listing and the workspace budget,
// and a sweep drops it whether or not anything reads it first.
import { describe, expect, test } from 'bun:test'

import {
  createScreenshotStore,
  ScreenshotStoreError,
} from '../shell/src/dev-runtime/browser/screenshots'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
} as const

const provenance = {
  ownerId: 'lane-1',
  laneKind: 'task_owned',
  origin: 'https://example.test',
  viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
  redacted: false,
} as const

/** A clock the test moves by hand, so expiry is exact. */
function clock() {
  let at = Date.parse('2026-01-01T00:00:00.000Z')
  return {
    now: () => new Date(at).toISOString(),
    advance: (ms: number) => {
      at += ms
    },
  }
}

const capture = (bytes: number) => ({
  bytes: new Uint8Array(bytes).fill(1),
  format: 'png' as const,
  width: 1,
  height: 1,
  provenance,
})

describe('screenshot retention', () => {
  test('list() and sweep() drop captures past their expiry', () => {
    const time = clock()
    const store = createScreenshotStore({ scope, now: time.now, retention: { ttlMs: 60_000 } })
    const first = store.record(capture(10))
    const second = store.record(capture(10))
    expect(store.list().map((ref) => ref.id)).toEqual([first.id, second.id])

    time.advance(60_000)
    // Past its expiry a capture is not listed, even before a sweep has removed it.
    expect(store.list()).toEqual([])
    expect(store.sweep()).toBe(2)
    expect(store.sweep()).toBe(0)
    expect(store.get(first.id)).toBeUndefined()
  })

  test('a capture is accepted once expiry frees the budget', () => {
    const time = clock()
    const store = createScreenshotStore({
      scope,
      now: time.now,
      retention: { maxTotalBytes: 100, ttlMs: 60_000 },
    })
    store.record(capture(60))
    // While the first capture is live it holds the budget.
    expect(() => store.record(capture(60))).toThrow(ScreenshotStoreError)

    time.advance(60_000)
    // Expired, it no longer counts: the same capture is accepted and is the only one listed.
    const fresh = store.record(capture(60))
    expect(store.list().map((ref) => ref.id)).toEqual([fresh.id])
  })
})

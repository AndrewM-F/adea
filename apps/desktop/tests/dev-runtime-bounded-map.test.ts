import { describe, expect, test } from 'bun:test'

import { CappedMap, ExpiringMap } from '../shell/src/dev-runtime/bounded-map'

describe('bounded maps', () => {
  test('a new plan drops the ones nobody committed before they expired', () => {
    let clock = 0
    const plans = new ExpiringMap<{ expiresAt: number }>(() => clock)
    for (let index = 0; index < 100; index += 1) {
      plans.set(`plan-${index}`, { expiresAt: clock + 10 })
      clock += 1
    }
    // The ten still inside their expiry; the other ninety were cancelled and are gone.
    expect([...plans.keys()]).toEqual(
      Array.from({ length: 10 }, (_, index) => `plan-${90 + index}`)
    )
    expect(plans.get('plan-99')).toEqual({ expiresAt: 109 })
  })

  test('a capped cache drops the reply written longest ago', () => {
    const cache = new CappedMap<number>(3)
    for (const [index, key] of ['a', 'b', 'c', 'a', 'd'].entries()) cache.set(key, index)
    expect([...cache.entries()]).toEqual([
      ['c', 2],
      ['a', 3],
      ['d', 4],
    ])
  })
})

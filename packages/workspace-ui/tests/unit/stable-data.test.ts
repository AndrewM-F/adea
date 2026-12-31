import { expect, test } from 'bun:test'

import { sameData, stableData } from '../../src/stable-data'

test('sameData compares plain API data structurally, including own undefined keys', () => {
  expect(
    sameData({ a: 1, nested: { list: ['x', 'y'] } }, { a: 1, nested: { list: ['x', 'y'] } })
  ).toBe(true)
  expect(sameData({ a: 1 }, { a: 2 })).toBe(false)
  expect(sameData({ list: [1, 2] }, { list: [1, 2, 3] })).toBe(false)
  // JSON would drop the undefined key and call these equal; the projection does not.
  expect(sameData({ value: undefined }, {})).toBe(false)
  expect(sameData({ value: undefined }, { value: undefined })).toBe(true)
  expect(sameData(Number.NaN, Number.NaN)).toBe(true)
  expect(sameData(null, undefined)).toBe(false)
})

test('stableData keeps the original object for a structurally equal replacement', () => {
  const cache: { value: { version: number } | undefined; primed: boolean } = {
    value: undefined,
    primed: false,
  }
  const first = { version: 1 }
  expect(stableData(cache, first)).toBe(first)
  const equal = { version: 1 }
  expect(stableData(cache, equal)).toBe(first)
  const changed = { version: 2 }
  expect(stableData(cache, changed)).toBe(changed)
  expect(stableData(cache, undefined)).toBeUndefined()
  expect(stableData(cache, undefined)).toBeUndefined()
})

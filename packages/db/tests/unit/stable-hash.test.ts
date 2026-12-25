import { expect, test } from 'bun:test'

import { compareByStableKey, hashPayload, stableKey } from '../../src/stable-hash'

test('equal values hash alike whatever order their keys were written in', () => {
  const left = { b: [{ y: 1, x: 2 }], a: 'one', skipped: undefined }
  const right = { a: 'one', b: [{ x: 2, y: 1 }] }
  expect(stableKey(left)).toBe('{"a":"one","b":[{"x":2,"y":1}]}')
  expect(hashPayload(left)).toBe(hashPayload(right))
  expect(hashPayload(left)).toMatch(/^[0-9a-f]{64}$/)
  expect(compareByStableKey(left, right)).toBe(0)
})

test('the order of a list, and every value, still counts', () => {
  expect(hashPayload([1, 2])).not.toBe(hashPayload([2, 1]))
  expect(hashPayload({ a: null })).not.toBe(hashPayload({}))
  expect([{ id: 'b' }, { id: 'a' }].toSorted(compareByStableKey)).toEqual([
    { id: 'a' },
    { id: 'b' },
  ])
})

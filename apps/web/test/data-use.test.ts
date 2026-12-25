import { expect, test } from 'bun:test'

import { refreshGap, sizeLabel } from '../src/lib/data-use'

test('less data spreads out list refreshes and leaves an open session alone', () => {
  expect(refreshGap(60_000, true)).toBe(180_000)
  expect(refreshGap(5_000, true)).toBe(5_000)
  expect(refreshGap(60_000, false)).toBe(60_000)
})

test('says a size a person can compare', () => {
  expect([0, 400, 820_000, 3_400_000].map(sizeLabel)).toEqual([
    'Nothing',
    'Under 1 KB',
    '820 KB',
    '3.4 MB',
  ])
})

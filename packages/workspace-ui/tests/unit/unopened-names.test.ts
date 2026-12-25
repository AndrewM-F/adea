import { expect, test } from 'bun:test'

import { holdsUnopened } from '../../src/unopened-names'

test('finds a record that did not open wherever a read lists it', () => {
  const unopened = { id: 'c', title: 'Private conversation', unopened: true }
  expect(holdsUnopened([{ id: 'a', title: 'Plan' }, unopened])).toBe(true)
  expect(holdsUnopened({ pages: [{ channels: [unopened], nextAfter: null }] })).toBe(true)
  expect(holdsUnopened({ artifact: unopened })).toBe(true)
  expect(holdsUnopened([{ id: 'a', title: 'Plan' }])).toBe(false)
  expect(holdsUnopened(undefined)).toBe(false)
  expect(holdsUnopened('unopened')).toBe(false)
})

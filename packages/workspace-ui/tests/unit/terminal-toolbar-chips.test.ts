import { expect, test } from 'bun:test'

import { chipDropIndex } from '../../src/terminal-toolbar-chips'

const chips = [
  { left: 0, width: 40 },
  { left: 44, width: 60 },
  { left: 108, width: 20 },
]

test('a pointer left of a chip midpoint drops before that chip', () => {
  expect(chipDropIndex(chips, 0)).toBe(0)
  expect(chipDropIndex(chips, 19)).toBe(0)
  expect(chipDropIndex(chips, 21)).toBe(1)
  expect(chipDropIndex(chips, 73)).toBe(1)
  expect(chipDropIndex(chips, 75)).toBe(2)
})

test('a pointer past the last midpoint, or over an empty group, drops at the end', () => {
  expect(chipDropIndex(chips, 500)).toBe(3)
  expect(chipDropIndex([], 10)).toBe(0)
})

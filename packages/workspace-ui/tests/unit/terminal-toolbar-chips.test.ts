import { expect, test } from 'bun:test'

import { chipDropIndex, chipName } from '../../src/terminal-toolbar-chips'

const chips = [
  { left: 0, width: 40, top: 10, height: 24 },
  { left: 44, width: 60, top: 10, height: 24 },
  { left: 108, width: 20, top: 10, height: 24 },
]

test('a pointer left of a chip midpoint drops before that chip', () => {
  expect(chipDropIndex(chips, 0, 20)).toBe(0)
  expect(chipDropIndex(chips, 19, 20)).toBe(0)
  expect(chipDropIndex(chips, 21, 20)).toBe(1)
  expect(chipDropIndex(chips, 73, 20)).toBe(1)
  expect(chipDropIndex(chips, 75, 20)).toBe(2)
})

test('a pointer past the last midpoint, or over an empty group, drops at the end', () => {
  expect(chipDropIndex(chips, 500, 20)).toBe(3)
  expect(chipDropIndex([], 10, 20)).toBe(0)
})

test('in a zone that wraps, the pointer is placed in its own row', () => {
  const wrapped = [...chips, { left: 0, width: 50, top: 40, height: 24 }]
  // Over the second row, left and right of its one chip.
  expect(chipDropIndex(wrapped, 5, 50)).toBe(3)
  expect(chipDropIndex(wrapped, 60, 50)).toBe(4)
  // Past the end of the first row: before the chip that starts the second.
  expect(chipDropIndex(wrapped, 500, 20)).toBe(3)
  expect(chipDropIndex(wrapped, 5, 37)).toBe(3)
  // In the zone's padding the nearest row counts.
  expect(chipDropIndex(wrapped, 21, 6)).toBe(1)
  expect(chipDropIndex(wrapped, 60, 68)).toBe(4)
})

test('a chip is named by the words drawn on it, then its full name, row and place', () => {
  expect(chipName('cwd', 'top', 0, 6)).toStartWith('Folder, Working directory, top, 1 of 6.')
  expect(chipName('pr', 'bottom', 2, 3)).toStartWith(
    'PR / MR, Pull or merge request, bottom, 3 of 3.'
  )
  expect(chipName('branch', 'hidden', 4, 9)).toStartWith('Git branch, hidden.')
})

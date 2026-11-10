import { describe, expect, test } from 'bun:test'

import { suggestWorktreeName } from '../src/sidebar/worktree-name'

/** A random source that replays `values`, then repeats the last one. */
const sequence = (...values: number[]) => {
  let index = 0
  return () => values[Math.min(index++, values.length - 1)]!
}

describe('suggestWorktreeName', () => {
  test('an adjective-noun name', () => {
    expect(suggestWorktreeName([], sequence(0, 0))).toBe('amber-badger')
    expect(suggestWorktreeName([], () => 0.999)).toMatch(/^[a-z]+-[a-z]+$/)
  })

  test('a taken name (with or without refs/heads/) is never suggested', () => {
    expect(suggestWorktreeName(['refs/heads/amber-badger'], sequence(0, 0, 0, 0.07))).toBe(
      'amber-comet'
    )
    // Every retry collides: a number makes it new.
    expect(suggestWorktreeName(['amber-badger', 'amber-badger-2'], () => 0)).toBe('amber-badger-3')
  })
})

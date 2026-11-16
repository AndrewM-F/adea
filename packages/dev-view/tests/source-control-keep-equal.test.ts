import { describe, expect, test } from 'bun:test'

import { keepEqual } from '../src/source-control-app/model/keep-equal'

describe('keepEqual', () => {
  test('equal data returns the previous value', () => {
    const previous = { rows: [{ key: 'a', n: 1 }], map: new Map([['x', { v: 1 }]]) }
    const next = { rows: [{ key: 'a', n: 1 }], map: new Map([['x', { v: 1 }]]) }
    expect(keepEqual(previous, next)).toBe(previous)
  })

  test('a changed row is replaced and its unchanged siblings are kept, matched by key', () => {
    const a = { key: 'a', n: 1 }
    const b = { key: 'b', n: 2 }
    const next = keepEqual(
      { rows: [a, b] },
      {
        rows: [
          { key: 'b', n: 3 },
          { key: 'a', n: 1 },
        ],
      }
    )
    expect(next.rows[1]).toBe(a)
    expect(next.rows[0]).not.toBe(b)
    expect(next.rows[0]).toEqual({ key: 'b', n: 3 })
  })

  test('an added or removed field is a change', () => {
    const previous = { a: 1 } as { a: number; b?: number }
    expect(keepEqual(previous, { a: 1, b: undefined })).not.toBe(previous)
    expect(keepEqual({ a: 1, b: 2 }, { a: 1 } as { a: number; b?: number })).toEqual({ a: 1 })
  })
})

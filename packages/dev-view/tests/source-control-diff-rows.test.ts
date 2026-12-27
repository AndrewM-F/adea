import { expect, test } from 'bun:test'

import { parsePatch, splitRows } from '../src/source-control-app/model/diff'

test('split rows pair adjacent runs in order and omit the missing side', () => {
  const rows = Object.freeze(parsePatch('+first\n-a\n-b\n+A\n+B\n+extra\n-c\n-d\n+C'))
  const pairs = splitRows(rows)
  expect(pairs).toHaveLength(6)
  const positions = [
    [null, 0],
    [1, 3],
    [2, 4],
    [null, 5],
    [6, 8],
    [7, null],
  ] as const
  for (const [index, [left, right]] of positions.entries()) {
    const pair = pairs[index]
    if (pair?.kind !== 'pair') throw new Error('Expected a split pair')
    if (left === null) expect(pair).not.toHaveProperty('left')
    else expect(pair.left).toBe(rows[left])
    if (right === null) expect(pair).not.toHaveProperty('right')
    else expect(pair.right).toBe(rows[right])
  }
})

test('context, metadata and hunk headers each interrupt pairing', () => {
  for (const separator of [' unchanged', '\\ No newline at end of file', '@@ -2 +4 @@']) {
    const rows = parsePatch('-old\n' + separator + '\n+new')
    const middle = rows[1]!
    const split = splitRows(rows)
    expect(split).toStrictEqual([
      { kind: 'pair', left: rows[0] },
      middle.kind === 'context' ? { kind: 'pair', left: middle, right: middle } : middle,
      { kind: 'pair', right: rows[2] },
    ])
    const line = split[1]
    if (line?.kind === 'pair') {
      expect(line.left).toBe(middle)
      expect(line.right).toBe(middle)
    }
  }
  expect(splitRows([])).toEqual([])
})

test('a deletion after a partial replacement starts a fresh run', () => {
  const rows = parsePatch('-a\n-b\n+A\n-c\n+C\n-tail')
  expect(splitRows(rows)).toStrictEqual([
    { kind: 'pair', left: rows[0], right: rows[2] },
    { kind: 'pair', left: rows[1] },
    { kind: 'pair', left: rows[3], right: rows[4] },
    { kind: 'pair', left: rows[5] },
  ])
})

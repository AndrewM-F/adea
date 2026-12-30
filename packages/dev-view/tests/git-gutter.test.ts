import { describe, expect, test } from 'bun:test'

import { diffLineChanges, type LineChange } from '../src/editor/git-gutter'

/** Base/current pair with `count` evenly spaced replaced lines after a common prefix/suffix. */
function scatteredReplacements(count: number): { base: string[]; current: string[] } {
  const base = Array.from({ length: 1400 }, (_, index) => `line ${index}`)
  const current = base.slice()
  for (let at = 0; at < count; at += 1) current[100 + at * 3] = `changed ${at}`
  return { base, current }
}

describe('git gutter diff', () => {
  test('an edit at the distance budget stays exact', () => {
    // 300 replaced lines cost 600 insertions+deletions, exactly MAX_EDIT_DISTANCE.
    const { base, current } = scatteredReplacements(300)
    const changes = diffLineChanges(base, current)
    expect(changes).toHaveLength(300)
    expect(changes.every((change) => change.kind === 'modified')).toBe(true)
    expect(changes.map((change) => change.line)).toEqual(
      Array.from({ length: 300 }, (_, at) => 100 + at * 3)
    )
  })

  test('past the distance budget the changed middle is a coarse modified block', () => {
    // 301 replacements cost 602 edits; the old and new algorithms both mark the trimmed middle.
    const { base, current } = scatteredReplacements(301)
    const changes = diffLineChanges(base, current)
    const first = 100
    const last = 100 + 300 * 3
    expect(changes).toHaveLength(last - first + 1)
    expect(changes[0]).toEqual({ line: first, kind: 'modified' })
    expect(changes[changes.length - 1]).toEqual({ line: last, kind: 'modified' })
    expect(
      changes.every((change, at) => change.line === first + at && change.kind === 'modified')
    ).toBe(true)
  })

  test('CR characters kept inside line content are compared as content', () => {
    const base = ['progress 10%\rprogress 100%', 'next', 'last']
    const current = ['progress 10%\rprogress 100%', 'NEXT', 'last']
    expect(diffLineChanges(base, current)).toEqual([{ line: 1, kind: 'modified' }])
    expect(diffLineChanges(['a\rb', 'c'], ['a\rB', 'c'])).toEqual([{ line: 0, kind: 'modified' }])
  })

  test('a large over-budget document stays within the per-edit cost budget', () => {
    const base = Array.from({ length: 10_000 }, (_, index) => `const value_${index} = ${index}`)
    const current = Array.from({ length: 10_000 }, (_, index) => `replacement line ${index}`)
    // Warm up the base-line index and the JIT.
    for (let at = 0; at < 5; at += 1) diffLineChanges(base, current)
    const samples: number[] = []
    let result: LineChange[] = []
    for (let at = 0; at < 31; at += 1) {
      const started = performance.now()
      result = diffLineChanges(base, current)
      samples.push(performance.now() - started)
    }
    samples.sort((left, right) => left - right)
    const median = samples[Math.floor(samples.length / 2)]!
    // The old Myers trace scan past 600 edits measured multiple ms; the bounded path is well under 1 ms.
    expect(median).toBeLessThan(2)
    expect(result).toHaveLength(10_000)
    expect(result[0]).toEqual({ line: 0, kind: 'modified' })
    expect(result[9999]).toEqual({ line: 9999, kind: 'modified' })
  })
})

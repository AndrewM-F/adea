import { describe, expect, test } from 'bun:test'

import {
  createPathIndex,
  fuzzyPathScore,
  rankPaths,
} from '../shell/src/dev-runtime/files/path-find'

describe('quick open file index', () => {
  test('ranks file-name matches over folder matches, then shorter paths', () => {
    const paths = ['src/components/button/index.ts', 'src/button.ts', 'docs/buttons-guide.md']
    expect(rankPaths(paths, 'button', 3)).toEqual([
      'src/button.ts',
      'docs/buttons-guide.md',
      'src/components/button/index.ts',
    ])
  })

  test('a file name typed in full comes first, however its folders are spelled', () => {
    const paths = [
      'apps/web/src/server/sim-r2-store.ts',
      'apps/web/src/server/restore.ts',
      'packages/dev-view/src/state/store.ts',
      'src/stores/other.ts',
    ]
    expect(rankPaths(paths, 'store.ts', 5)[0]).toBe('packages/dev-view/src/state/store.ts')
    expect(rankPaths(paths, 'state/store', 5)[0]).toBe('packages/dev-view/src/state/store.ts')
  })

  test('is a case-insensitive subsequence match and ignores spaces in the query', () => {
    expect(fuzzyPathScore('src/app.tsx', 'sapx')).toBeDefined()
    expect(fuzzyPathScore('src/app.tsx', 'xz')).toBeUndefined()
    expect(rankPaths(['Src/App.TSX'], 'app tsx', 5)).toEqual(['Src/App.TSX'])
    expect(rankPaths(['a.ts'], '   ', 5)).toEqual([])
  })

  test('walks a worktree once per generation within the cache window', async () => {
    let walks = 0
    let clock = 0
    const index = createPathIndex({
      list: async () => {
        walks += 1
        return ['a/one.ts', 'b/two.ts']
      },
      now: () => clock,
      ttlMs: 1000,
    })
    const input = { worktreeId: 'w', generation: 1, canonicalRoot: '/r', limit: 10 }
    expect(await index.find({ ...input, query: 'one' })).toEqual(['a/one.ts'])
    expect(await index.find({ ...input, query: 'two' })).toEqual(['b/two.ts'])
    expect(walks).toBe(1)
    await index.find({ ...input, generation: 2, query: 'one' })
    expect(walks).toBe(2)
    clock = 5000
    await index.find({ ...input, generation: 2, query: 'one' })
    expect(walks).toBe(3)
  })

  test('does not keep a failed walk', async () => {
    let fail = true
    const index = createPathIndex({
      list: async () => {
        if (fail) throw new Error('rg failed')
        return ['x.ts']
      },
    })
    const input = { worktreeId: 'w', generation: 1, canonicalRoot: '/r', query: 'x', limit: 5 }
    await expect(index.find(input)).rejects.toThrow('rg failed')
    fail = false
    expect(await index.find(input)).toEqual(['x.ts'])
  })
})

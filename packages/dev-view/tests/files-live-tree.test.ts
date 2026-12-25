/*
 * Files pane model, live tree: in-place re-listing that keeps expanded folders, git tints rolled
 * up to folders, inline-create targets and name checks, and quick open's `path:line` and
 * recent-files ordering.
 */
import { describe, expect, test } from 'bun:test'

import type { FileEntry } from '@adea-ai/types/dev-runtime'

import {
  ancestorsOf,
  createTargetFolder,
  entryNameProblem,
  indexNodes,
  markerTint,
  mergeListing,
  parseQuickOpenQuery,
  replaceDirectoryListing,
  tintMap,
  withRecentFirst,
  type ModificationMarker,
} from '../src/files/files-model'

function entry(relativePath: string, kind: FileEntry['kind'], mtimeNs = '1'): FileEntry {
  return {
    path: { worktreeId: 'wt-1', rootIdentity: { mtimeNs: '1', size: '1' }, relativePath },
    identity: { mtimeNs, size: '7' },
    kind,
    size: '7',
    observedAt: '2026-01-01T00:00:00.000Z',
  }
}

const marker = (staged: string, unstaged: string, untracked = false): ModificationMarker => ({
  staged,
  unstaged,
  untracked,
})

describe('live tree', () => {
  const base = mergeListing(
    mergeListing([], [entry('src', 'directory'), entry('a.ts', 'file'), entry('b.ts', 'file')]),
    [entry('src/one.ts', 'file')]
  )

  test('a fresh listing drops gone entries, adds new ones and keeps loaded folders', () => {
    const next = replaceDirectoryListing(base, '', [
      entry('src', 'directory', '2'),
      entry('b.ts', 'file'),
      entry('c.ts', 'file'),
    ])
    expect(next.map((node) => node.relativePath)).toEqual(['src', 'b.ts', 'c.ts'])
    expect(next[0]?.children.map((node) => node.relativePath)).toEqual(['src/one.ts'])
  })

  test('an unchanged listing returns the same tree', () => {
    const same = replaceDirectoryListing(base, '', [
      entry('src', 'directory'),
      entry('a.ts', 'file'),
      entry('b.ts', 'file'),
    ])
    expect(same).toBe(base)
  })

  test('a nested folder is re-listed in place', () => {
    const next = replaceDirectoryListing(base, 'src', [entry('src/two.ts', 'file')])
    expect(indexNodes(next).has('src/one.ts')).toBe(false)
    expect(indexNodes(next).has('src/two.ts')).toBe(true)
    expect(next[1]).toBe(base[1])
  })

  test('ancestors, create targets and name checks', () => {
    expect(ancestorsOf('a/b/c.ts')).toEqual(['a', 'a/b'])
    expect(ancestorsOf('c.ts')).toEqual([])
    const index = indexNodes(base)
    expect(createTargetFolder(undefined)).toBe('')
    expect(createTargetFolder(index.get('src'))).toBe('src')
    expect(createTargetFolder(index.get('src/one.ts'))).toBe('src')
    expect(createTargetFolder(index.get('a.ts'))).toBe('')
    expect(entryNameProblem('.env')).toBeUndefined()
    expect(entryNameProblem('')).toBeDefined()
    expect(entryNameProblem('a/b')).toBeDefined()
    expect(entryNameProblem('..')).toBeDefined()
    expect(entryNameProblem('.git')).toBeDefined()
  })

  test('git tints per file, and folders take the strongest tint below them', () => {
    expect(markerTint(marker('M', '.'))).toBe('modified')
    expect(markerTint(marker('A', '.'))).toBe('added')
    expect(markerTint(marker('.', 'D'))).toBe('deleted')
    expect(markerTint(marker('R', '.'))).toBe('renamed')
    expect(markerTint(marker('U', 'U'))).toBe('conflict')
    expect(markerTint(marker('?', '?', true))).toBe('untracked')
    expect(markerTint(marker('.', '.'))).toBeUndefined()
    const tints = tintMap(
      new Map([
        ['src/new.ts', marker('?', '?', true)],
        ['src/deep/edit.ts', marker('.', 'M')],
        ['top.ts', marker('A', '.')],
      ])
    )
    expect(tints.get('src')).toBe('modified')
    expect(tints.get('src/deep')).toBe('modified')
    expect(tints.get('src/new.ts')).toBe('untracked')
    expect(tints.get('top.ts')).toBe('added')
  })

  test('a folder that lost a file reads as changed, not as deleted', () => {
    const tints = tintMap(new Map([['src/gone.ts', marker('.', 'D')]]))
    expect(tints.get('src/gone.ts')).toBe('deleted')
    expect(tints.get('src')).toBe('modified')
  })

  test('quick open reads path:line[:column]', () => {
    expect(parseQuickOpenQuery(' app.ts ')).toEqual({ text: 'app.ts' })
    expect(parseQuickOpenQuery('src/app.ts:42')).toEqual({ text: 'src/app.ts', line: 42 })
    expect(parseQuickOpenQuery('app:42:7')).toEqual({ text: 'app', line: 42, column: 7 })
    expect(parseQuickOpenQuery(':42')).toEqual({ text: ':42' })
    expect(parseQuickOpenQuery('app:0')).toEqual({ text: 'app' })
  })

  test('recent files that match come first, without repeats', () => {
    const ranked = ['src/app.ts', 'src/apple.ts', 'lib/app-utils.ts']
    expect(withRecentFirst(ranked, ['lib/app-utils.ts', 'README.md'], 'app')).toEqual([
      'lib/app-utils.ts',
      'src/app.ts',
      'src/apple.ts',
    ])
    expect(withRecentFirst([], ['a', 'b'], '')).toEqual(['a', 'b'])
    expect(withRecentFirst(ranked, [], 'app', 2)).toHaveLength(2)
  })
})

/*
 * Files pane model tests (#399): tree merging with deterministic ordering,
 * visible-row flattening, filtering, quick-open ranking, and modification
 * markers.
 */
import { describe, expect, test } from 'bun:test'

import type { FileEntry } from '@adea-ai/types/dev-runtime'

import {
  createQuickOpenIndex,
  findNode,
  flattenPaths,
  markerMap,
  mergeListing,
  visibleRows,
} from '../src/files/files-model'

function entry(relativePath: string, kind: FileEntry['kind']): FileEntry {
  return {
    path: {
      worktreeId: 'wt-1',
      rootIdentity: { mtimeNs: '1', size: '1' },
      relativePath,
    },
    identity: { mtimeNs: '111', size: '7' },
    kind,
    size: '7',
    observedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** One listing entry, for the merge-immutability pin below. */
function listingEntry(relativePath: string, kind = 'file') {
  return {
    identity: { mtimeNs: '1', size: '10' },
    kind,
    observedAt: '2026-09-25T00:00:00.000Z',
    path: { rootIdentity: { mtimeNs: '1', size: '1' }, relativePath, worktreeId: 'wt-1' },
    size: '10',
  }
}

describe('files tree model', () => {
  test('merges listings with directories before files, then by name', () => {
    let nodes = mergeListing(
      [],
      [entry('zeta.ts', 'file'), entry('src', 'directory'), entry('alpha.ts', 'file')]
    )
    expect(nodes.map((node) => node.name)).toEqual(['src', 'alpha.ts', 'zeta.ts'])
    nodes = mergeListing(nodes, [entry('src/inner.ts', 'file')])
    expect(nodes[0]?.children.map((child) => child.relativePath)).toEqual(['src/inner.ts'])
  })

  test('a merge never writes to the tree it was given', () => {
    const first = mergeListing(
      [],
      [listingEntry('src', 'directory'), listingEntry('src/a.ts'), listingEntry('top.ts')]
    )
    const before = JSON.stringify(first)

    // The second page touches an existing directory, an existing directory's
    // sibling, and a brand-new top-level file. Copy-on-write means the tree the
    // caller still holds is untouched, while the result carries every entry.
    const merged = mergeListing(first, [listingEntry('src/b.ts'), listingEntry('other.ts')])

    expect(JSON.stringify(first)).toBe(before)
    expect(merged).not.toBe(first)
    expect(visibleRows(merged, new Set(['src'])).map((row) => row.node.relativePath)).toEqual([
      'src',
      'src/a.ts',
      'src/b.ts',
      'other.ts',
      'top.ts',
    ])
    // The untouched entry is the same node, not a copy of it.
    const beforeTop = visibleRows(first, new Set<string>()).find(
      (row) => row.node.relativePath === 'top.ts'
    )
    const afterTop = visibleRows(merged, new Set<string>()).find(
      (row) => row.node.relativePath === 'top.ts'
    )
    expect(afterTop?.node).toBe(beforeTop?.node)
  })

  test('visible rows flatten only expanded directories', () => {
    let nodes = mergeListing([], [entry('src', 'directory'), entry('README.md', 'file')])
    nodes = mergeListing(nodes, [entry('src/a.ts', 'file'), entry('src/b.ts', 'file')])
    const collapsed = visibleRows(nodes, new Set())
    expect(collapsed.map((row) => row.node.name)).toEqual(['src', 'README.md'])
    const expanded = visibleRows(nodes, new Set(['src']))
    expect(expanded.map((row) => row.node.relativePath)).toEqual([
      'src',
      'src/a.ts',
      'src/b.ts',
      'README.md',
    ])
    expect(expanded[1]?.depth).toBe(1)
  })

  test('markers map by path and badge prefers untracked then staged', () => {
    const markers = markerMap([
      { path: { relativePath: 'a.ts' }, staged: 'M', unstaged: '.', untracked: false },
      { path: { relativePath: 'b.ts' }, staged: '.', unstaged: 'D', untracked: false },
      { path: { relativePath: 'c.ts' }, staged: '?', unstaged: '?', untracked: true },
      { path: { relativePath: 'd.ts' }, staged: '.', unstaged: '.', untracked: false },
    ])
    expect(markers.get('a.ts')?.staged).toBe('M')
    expect(markers.get('b.ts')?.unstaged).toBe('D')
    expect(markers.get('c.ts')?.untracked).toBe(true)
    expect(markers.get('d.ts')?.untracked).toBe(false)
  })

  test('fuzzy quick open matches in-order subsequences and prefers boundaries and filenames', () => {
    const paths = [
      'src/lib/view-model.ts',
      'docs/viewmodel-notes.md',
      'apps/viewer/index.ts',
      'unrelated.md',
    ]
    // "vm" is a subsequence of "view-model" (boundary runs) and "viewmodel".
    const ranked = createQuickOpenIndex(paths).search('vm')
    expect(ranked.length).toBe(2)
    expect(ranked).toContain('src/lib/view-model.ts')
    expect(ranked).toContain('docs/viewmodel-notes.md')
    // A match whose characters all sit inside the filename outranks a match
    // inside a directory part.
    const scoped = ['readme/notes.md', 'src/readme.md']
    expect(createQuickOpenIndex(scoped).search('readme')[0]).toBe('src/readme.md')
    // A name typed in full wins, although its folders hold the same letters earlier.
    const named = ['web/src/server/sim-r2-store.ts', 'packages/dev-view/src/state/store.ts']
    expect(createQuickOpenIndex(named).search('store.ts')[0]).toBe(named[1]!)
    // Non-matching needles return nothing; empty queries never rank.
    expect(createQuickOpenIndex(paths).search('zzz')).toEqual([])
    expect(createQuickOpenIndex(paths).search('')).toEqual([])
    // Bounded results.
    const many = Array.from({ length: 50 }, (_, index) => `src/file-${index}.ts`)
    expect(createQuickOpenIndex(many).search('file').length).toBe(20)
  })
})

describe('row and quick-open stability', () => {
  test('expanding a folder keeps the row objects of every row it did not touch', () => {
    const tree = mergeListing(
      [],
      [
        entry('a', 'directory'),
        entry('b', 'directory'),
        entry('c.ts', 'file'),
        entry('d.ts', 'file'),
      ]
    )
    const before = visibleRows(tree, new Set())
    const expandedTree = mergeListing(tree, [entry('b/inner.ts', 'file')])
    const after = visibleRows(expandedTree, new Set(['b']))
    const byPath = new Map(after.map((row) => [row.node.relativePath, row]))
    // Untouched siblings keep their row objects, so the keyed list keeps their DOM.
    for (const path of ['a', 'c.ts', 'd.ts']) {
      expect(byPath.get(path)).toBe(before.find((row) => row.node.relativePath === path))
    }
    // The folder that changed gets a new row; its child appears one level down.
    expect(byPath.get('b')).not.toBe(before.find((row) => row.node.relativePath === 'b'))
    expect(byPath.get('b/inner.ts')?.depth).toBe(1)
    // Collapsing again changes no node, so every row is the same object.
    const collapsed = visibleRows(expandedTree, new Set())
    expect(collapsed.map((row) => row.node.relativePath)).toEqual(['a', 'b', 'c.ts', 'd.ts'])
    expect(collapsed[0]).toBe(after[0])
  })

  test('the quick-open index ranks exactly like a fresh ranking, key by key', () => {
    const paths: string[] = []
    for (let dir = 0; dir < 30; dir += 1)
      for (let file = 0; file < 40; file += 1) paths.push(`src/mod-${dir}/File_${file}.ts`)
    paths.push('README.md', 'src/main.ts', 'src/mod-3/file.ts')
    const index = createQuickOpenIndex(paths)
    for (const query of [
      'm',
      'mo',
      'mod',
      'mod3',
      'mod3f',
      'mod3fi',
      'mod3file',
      'x',
      'r',
      'rea',
    ]) {
      expect(index.search(query)).toEqual(reference(paths, query))
    }
    // A query that does not extend the last one is ranked from scratch.
    expect(index.search('file')).toEqual(reference(paths, 'file'))
    expect(index.search('')).toEqual([])
  })
})

/** The ranking as the original implementation computed it: score all, sort all. */
function reference(paths: readonly string[], query: string, limit = 20): string[] {
  const needle = query.toLowerCase()
  if (needle.length === 0) return []
  const scored: { path: string; score: number }[] = []
  for (const path of paths) {
    const candidate = path.toLowerCase()
    const filenameStart = candidate.lastIndexOf('/') + 1
    let score = 0
    let at = 0
    let previous = -2
    for (let index = 0; index < candidate.length && at < needle.length; index += 1) {
      if (candidate[index] !== needle[at]) continue
      if (index === previous + 1) score += 8
      if (index === 0 || '/-_. '.includes(candidate[index - 1]!)) score += 10
      if (index >= filenameStart) score += 6
      score += 1
      previous = index
      at += 1
    }
    if (at === needle.length) scored.push({ path, score })
  }
  return scored
    .toSorted((left, right) =>
      left.score !== right.score
        ? right.score - left.score
        : left.path.length - right.path.length || left.path.localeCompare(right.path)
    )
    .slice(0, limit)
    .map((item) => item.path)
}

describe('findNode and flattenPaths', () => {
  const tree = mergeListing(
    [],
    [
      entry('src', 'directory'),
      entry('src/a.ts', 'file'),
      entry('src/lib', 'directory'),
      entry('src/lib/b.ts', 'file'),
      entry('src-old', 'directory'),
      entry('src-old/c.ts', 'file'),
      entry('README.md', 'file'),
    ]
  )

  test('walks the path one level at a time', () => {
    expect(findNode(tree, 'src/lib/b.ts')?.name).toBe('b.ts')
    expect(findNode(tree, 'src-old/c.ts')?.name).toBe('c.ts')
    expect(findNode(tree, 'src/lib')?.kind).toBe('directory')
    expect(findNode(tree, 'README.md')?.kind).toBe('file')
    expect(findNode(tree, 'src/missing.ts')).toBeUndefined()
    expect(findNode(tree, 'missing/b.ts')).toBeUndefined()
    expect(findNode(tree, '')).toBeUndefined()
  })

  test('lists every loaded file depth first', () => {
    expect(flattenPaths(tree)).toEqual(['src/lib/b.ts', 'src/a.ts', 'src-old/c.ts', 'README.md'])
  })
})

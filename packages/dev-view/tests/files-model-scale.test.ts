/*
 * Files model at scale. The audit flagged the `push(...recurse())` pattern in
 * this model as "suspected, unproven" because no fixture was ever large enough
 * to settle it. These settle it, and pin the flattening cost at a size a real
 * monorepo actually reaches.
 *
 * Measured on this runtime: `arr.push(...other)` survives 600k arguments and
 * throws a RangeError from 700k up. So the spread form was a distant ceiling,
 * not a routine one. These tests cover the size a real monorepo reaches
 * (100k children) and a 2,000-deep chain, and guard against a quadratic
 * regression in the flattening.
 *
 * Honest scope: at 100k the spread form ALSO passes, so these tests do NOT
 * discriminate the in-place append. Proving that would need a ~700k-entry
 * fixture — hundreds of MB and seconds of CI time for a case no real workspace
 * reaches. The append is kept because it removes the ceiling for free, not
 * because a test here demands it.
 */
import { describe, expect, spyOn, test } from 'bun:test'

import type { FileTreeNode } from '../src/files/files-model'
import { RowGeometry, rowWindow } from '../src/files/row-window'
import {
  createQuickOpenIndex,
  treeItemForRow,
  visibleProjection,
  visibleRows,
} from '../src/files/files-model'
import { startCpuBound } from '../../types/tests/support/cpu-time'

const WIDE = 100_000

function node(relativePath: string, kind: 'file' | 'directory'): FileTreeNode {
  return {
    children: [],
    kind,
    relativePath,
  } as unknown as FileTreeNode
}

/** One directory holding WIDE files. */
function wideTree(): FileTreeNode {
  return {
    children: Array.from({ length: WIDE }, (_, index) =>
      node(`node_modules/pkg-${index}/index.js`, 'file')
    ),
    kind: 'directory',
    relativePath: 'node_modules',
  } as unknown as FileTreeNode
}

/** A chain `DEPTH` directories deep, the last holding a file. */
function deepTree(depth: number): FileTreeNode {
  let current = node('leaf.txt', 'file')
  for (let level = depth - 1; level >= 0; level -= 1)
    current = {
      children: [current],
      kind: 'directory',
      relativePath: `d${level}`,
    } as unknown as FileTreeNode
  return current
}

describe('files model at scale', () => {
  test('flattens a directory with 100,000 children', () => {
    const root = wideTree()
    const stop = startCpuBound()
    const rows = visibleRows([root], new Set([root.relativePath]))
    const elapsed = stop()
    // The directory row itself, plus one row per child.
    expect(rows).toHaveLength(WIDE + 1)
    expect(rows[0]?.node.relativePath).toBe('node_modules')
    expect(rows[1]?.node.relativePath).toBe('node_modules/pkg-0/index.js')
    expect(rows.at(-1)?.node.relativePath).toBe(`node_modules/pkg-${WIDE - 1}/index.js`)
    expect(rows[1]?.depth).toBe(1)
    expect(rows[1]?.hasChildren).toBe(false)
    // Guards against a quadratic regression, not a wall-clock promise.
    expect(elapsed).toBeLessThan(5_000)
  }, 30_000)

  test('projects 100,000 expanded rows with exact cached descriptors', () => {
    const root = wideTree()
    const expanded = new Set([root.relativePath])
    const projection = visibleProjection([root], expanded)
    expect(projection.rows).toHaveLength(WIDE + 1)
    expect(projection.items).toHaveLength(WIDE + 1)
    expect(projection.items[0]).toEqual({
      id: 'node_modules',
      parentId: null,
      level: 1,
      expandable: true,
      expanded: true,
    })
    expect(projection.items[1]).toEqual({
      id: 'node_modules/pkg-0/index.js',
      parentId: 'node_modules/pkg-0',
      level: 2,
      expandable: false,
      expanded: false,
    })
    expect(projection.items.at(-1)?.id).toBe(`node_modules/pkg-${WIDE - 1}/index.js`)
    const again = visibleProjection([root], expanded)
    // A full projection rebuild reuses cached row and descriptor objects.
    expect(again.rows[1]).toBe(projection.rows[1])
    expect(again.items[0]).toBe(projection.items[0])
    expect(again.items[2]).toBe(projection.items[2])
    expect(treeItemForRow(again.rows[1]!, expanded)).toBe(again.items[1])
    const collapsed = visibleProjection([root], new Set())
    expect(collapsed.items).toHaveLength(1)
    expect(collapsed.items[0]?.expanded).toBe(false)
    expect(collapsed.items[0]?.expandable).toBe(true)
    expect(visibleProjection([root], expanded).items[0]).toBe(projection.items[0])
  }, 30_000)

  test('flattens a 2,000-deep directory chain', () => {
    const root = deepTree(2_000)
    const expanded = new Set<string>()
    for (let level = 0; level < 2_000; level += 1) expanded.add(`d${level}`)
    const rows = visibleRows([root], expanded)
    // Every directory in the chain, plus the leaf file.
    expect(rows).toHaveLength(2_001)
    expect(rows[0]?.depth).toBe(0)
    expect(rows.at(-1)?.node.relativePath).toBe('leaf.txt')
    expect(rows.at(-1)?.depth).toBe(2_000)
  }, 30_000)

  test('ranks 50,000 loaded paths incrementally without per-match score objects', () => {
    const paths = Array.from({ length: 50_000 }, (_, index) => {
      const root = ['packages', 'apps', 'libs', 'services'][index % 4]!
      const pkg = String(index % 500).padStart(3, '0')
      const area = ['src', 'src/lib', 'test', 'src/features'][index % 4]!
      const base = ['index', 'view-model', 'file-search', 'store'][index % 4]!
      return `${root}/pkg-${pkg}/${area}/mod-${index % 40}/${base}-${index % 1000}.ts`
    })
    const index = createQuickOpenIndex(paths)
    const originalPush = Array.prototype.push
    let pushed = 0
    const pushSpy = spyOn(Array.prototype, 'push').mockImplementation(function (
      this: unknown[],
      ...items: unknown[]
    ) {
      pushed += items.length
      return originalPush.apply(this, items)
    })
    let first: readonly string[]
    let second: readonly string[]
    let third: readonly string[]
    try {
      first = index.search('s')
      expect(pushed).toBeLessThanOrEqual(paths.length)
      pushed = 0
      second = index.search('sr')
      expect(pushed).toBeLessThanOrEqual(paths.length)
      pushed = 0
      third = index.search('src/')
      expect(pushed).toBeLessThanOrEqual(paths.length)
    } finally {
      pushSpy.mockRestore()
    }
    // Prefix reuse must rank exactly like ranking every path afresh.
    expect(first).toEqual(createQuickOpenIndex(paths).search('s'))
    expect(second).toEqual(createQuickOpenIndex(paths).search('sr'))
    expect(third).toEqual(createQuickOpenIndex(paths).search('src/'))
    expect(first).toHaveLength(20)
    expect(second).toHaveLength(20)
    expect(third).toHaveLength(20)

    // Paths are folded once per path set, not once per keystroke.
    const originalLower = String.prototype.toLowerCase
    let folds = 0
    const lowerSpy = spyOn(String.prototype, 'toLowerCase').mockImplementation(function (
      this: string
    ) {
      folds += 1
      return originalLower.call(this)
    })
    try {
      const incremental = createQuickOpenIndex(paths)
      incremental.search('s')
      incremental.search('sr')
      incremental.search('src/')
      expect(folds).toBe(paths.length + 3)
    } finally {
      lowerSpy.mockRestore()
    }
  }, 30_000)

  test('windows a 100,000-row list to the viewport', () => {
    // The window math is what keeps a 100k-row tree from mounting 100k rows,
    // so pin it against a total that large — the existing row-window tests use
    // totals in the hundreds.
    const geometry = new RowGeometry()
    const ids = Array.from({ length: WIDE + 1 }, (_, index) => `row-${index}`)
    geometry.replaceItems(ids)
    geometry.applyMeasurements(ids.map((id) => ({ id, blockSize: 24 })))
    const slice = rowWindow({
      geometry,
      scrollTop: 48_000,
      viewportHeight: 600,
    })
    expect(slice.start).toBeGreaterThan(0)
    expect(slice.end - slice.start).toBeLessThan(200)
    // The variable-height offset stands in for rows before the mounted window.
    expect(slice.offset).toBe(slice.start * 24)
    expect(slice.offset).toBeLessThan(48_000)
    expect(slice.start).toBeLessThanOrEqual(WIDE)
    expect(slice.end).toBeLessThanOrEqual(WIDE + 1)
  }, 10_000)
})

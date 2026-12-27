import { expect, test } from 'bun:test'
import { createQuickOpenIndex, type FileTreeNode, visibleRows } from '../src/files/files-model'

const file = (relativePath: string): FileTreeNode => ({
  name: relativePath,
  relativePath,
  kind: 'file',
  children: [],
})

test('expanded rows keep sibling order, starting depth and identity through a collapse', () => {
  const leaf = file('src/lib/main.ts')
  const lib: FileTreeNode = { ...file('src/lib'), kind: 'directory', children: [leaf] }
  const sibling = file('src/index.ts')
  const src: FileTreeNode = { ...file('src'), kind: 'directory', children: [lib, sibling] }
  const last = file('readme')
  const tree = Object.freeze([src, last])
  const open = new Set(['src', 'src/lib'])
  const rows = visibleRows(tree, open, 3)
  expect(rows.map((row) => row.depth)).toEqual([3, 4, 5, 4, 3])
  expect(rows.map((row) => row.node)).toEqual([src, lib, leaf, sibling, last])
  expect(rows[2]!.node).toBe(leaf)
  const collapsed = visibleRows(tree, new Set(['src']), 3)
  expect(collapsed).toHaveLength(4)
  expect(collapsed[2]).toBe(rows[3])
  expect(collapsed[3]).toBe(rows[4])
  expect(visibleRows(tree, open, 3)[2]).toBe(rows[2])
})

test('quick open preserves boundary, basename and consecutive bonuses as the query changes', () => {
  const paths = Object.freeze([
    'dir/ab',
    'a/b',
    'dir/a_b',
    'a-ab',
    'ab/xx',
    'x/ab.txt',
    'AB',
    '😀/a💡b.ts',
    'x/foo_ab.ts',
    'a_b',
    'x/no',
    'a/b',
    'a-/b',
    'ab/a/b',
  ])
  const index = createQuickOpenIndex(paths)
  expect(index.search('a', 1)).toEqual(['AB'])
  expect(index.search('ab', 6)).toEqual(['AB', 'dir/ab', 'a_b', 'dir/a_b', 'a-ab', 'x/ab.txt'])
  expect(index.search('ab.')).toEqual(['x/ab.txt', 'x/foo_ab.ts', '😀/a💡b.ts'])
  expect(index.search('a/b')).toEqual(['a-/b', 'a/b', 'a/b', 'ab/a/b'])
  expect(index.search('a💡b')).toEqual(['😀/a💡b.ts'])
  expect(index.search('a💡bb')).toEqual([])
})

import { expect, test } from 'bun:test'
import {
  createQuickOpenIndex,
  indexNodes,
  isNodeVisible,
  resolveActiveRowId,
  treeItemForRow,
  visibleProjection,
  visibleRows,
  type FileTreeNode,
} from '../src/files/files-model'

const file = (relativePath: string): FileTreeNode => ({
  name: relativePath,
  relativePath,
  kind: 'file',
  children: [],
})

function hierarchy(): readonly FileTreeNode[] {
  const main: FileTreeNode = {
    name: 'main.ts',
    relativePath: 'src/lib/main.ts',
    kind: 'file',
    children: [],
  }
  const lib: FileTreeNode = {
    name: 'lib',
    relativePath: 'src/lib',
    kind: 'directory',
    children: [main],
  }
  const index: FileTreeNode = {
    name: 'index.ts',
    relativePath: 'src/index.ts',
    kind: 'file',
    children: [],
  }
  const src: FileTreeNode = {
    name: 'src',
    relativePath: 'src',
    kind: 'directory',
    children: [lib, index],
  }
  return [src, { name: 'README.md', relativePath: 'README.md', kind: 'file', children: [] }]
}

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

test('visible projection emits exact cached descriptors in one traversal', () => {
  const tree = hierarchy()
  const open = new Set(['src'])
  const projection = visibleProjection(tree, open)
  const listed = visibleRows(tree, open)
  expect(projection.rows.map((row) => row.node.relativePath)).toEqual([
    'src',
    'src/lib',
    'src/index.ts',
    'README.md',
  ])
  expect(projection.items).toEqual([
    { id: 'src', parentId: null, level: 1, expandable: true, expanded: true },
    { id: 'src/lib', parentId: 'src', level: 2, expandable: true, expanded: false },
    { id: 'src/index.ts', parentId: 'src', level: 2, expandable: false, expanded: false },
    { id: 'README.md', parentId: null, level: 1, expandable: false, expanded: false },
  ])
  for (let index = 0; index < projection.rows.length; index += 1) {
    expect(projection.rows[index]).toBe(listed[index])
    expect(treeItemForRow(projection.rows[index]!, open)).toBe(projection.items[index]!)
  }
  const collapsed = visibleProjection(tree, new Set())
  expect(collapsed.items.map((item) => item.id)).toEqual(['src', 'README.md'])
  expect(collapsed.items[0]).not.toBe(projection.items[0])
  expect(collapsed.items[1]).toBe(projection.items[3])
  const openLib = visibleProjection(tree, new Set(['src', 'src/lib']))
  expect(openLib.items[0]).toBe(projection.items[0])
  expect(openLib.items[1]).toEqual({
    id: 'src/lib',
    parentId: 'src',
    level: 2,
    expandable: true,
    expanded: true,
  })
  expect(treeItemForRow(openLib.rows[3]!, new Set(['src', 'src/lib']))).toBe(projection.items[2])
  expect(visibleProjection(tree, new Set()).items[0]).toBe(collapsed.items[0])
})

test('active row visibility follows expanded ancestors and nearest fallback', () => {
  const tree = hierarchy()
  const index = indexNodes(tree)
  expect(isNodeVisible(index, new Set(['src']), 'src/index.ts')).toBe(true)
  expect(isNodeVisible(index, new Set(['src']), 'src/lib/main.ts')).toBe(false)
  expect(isNodeVisible(index, new Set(['src', 'src/lib']), 'src/lib/main.ts')).toBe(true)
  expect(isNodeVisible(index, new Set(['src']), 'missing')).toBe(false)
  const before = visibleProjection(tree, new Set(['src'])).items
  const collapsed = new Set<string>()
  expect(
    resolveActiveRowId('src/index.ts', undefined, before, (id) =>
      isNodeVisible(index, collapsed, id)
    )
  ).toBe('README.md')
  expect(
    resolveActiveRowId('src/index.ts', 'src', before, (id) => isNodeVisible(index, collapsed, id))
  ).toBe('src')
  expect(resolveActiveRowId(null, 'src', before, (id) => isNodeVisible(index, collapsed, id))).toBe(
    null
  )
  const withoutReadme = indexNodes(tree.slice(0, 1))
  expect(
    resolveActiveRowId('README.md', 'README.md', before, (id) =>
      isNodeVisible(withoutReadme, collapsed, id)
    )
  ).toBe('src')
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

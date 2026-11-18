import { describe, expect, test } from 'bun:test'

import { discoverFolders, searchDiscoveredFolders } from '../src/sidebar/folder-discovery'
import { resolvePastedPath } from '../src/sidebar/t3-browse-path'

const tree: Record<string, readonly string[]> = {
  '~/': ['Developer', 'Desktop', 'Library', 'Music', 'notes', 'node_modules'],
  '/Users/me/Developer/': ['Adea', 'scratch'],
  '/Users/me/Desktop/': ['mockups'],
  '/Users/me/Developer/Adea/': ['adea', 'ui'],
  '/Users/me/Developer/scratch/': [],
}
const parentOf = (directory: string) =>
  directory === '~/' ? '/Users/me' : directory.replace(/\/$/, '')

const browse = async (directory: string) => {
  const names = tree[directory]
  if (!names) throw new Error(`no folder at ${directory}`)
  return names.map((name) => ({ name, fullPath: `${parentOf(directory)}/${name}` }))
}

describe('folder discovery', () => {
  test('lists home, the code and shallow roots, and one level under each code folder', async () => {
    const found = await discoverFolders(browse)
    const paths = found.map((folder) => folder.fullPath)
    expect(paths).toContain('/Users/me/Developer/Adea/adea')
    expect(paths).toContain('/Users/me/Desktop/mockups')
    expect(paths).toContain('/Users/me/notes')
    // Desktop is searched one level only; system folders and node_modules are skipped.
    expect(paths.some((path) => path.endsWith('/Library') || path.endsWith('/Music'))).toBe(false)
    expect(paths.some((path) => path.includes('node_modules'))).toBe(false)
  })

  test('stops at the listing limit', async () => {
    const calls: string[] = []
    await discoverFolders(async (directory) => {
      calls.push(directory)
      return browse(directory)
    }, 2)
    expect(calls).toHaveLength(2)
  })

  test('search ranks the whole name, then a prefix, then a word, shallow first', async () => {
    const found = await discoverFolders(browse)
    expect(searchDiscoveredFolders(found, 'adea').map((folder) => folder.fullPath)).toEqual([
      '/Users/me/Developer/Adea',
      '/Users/me/Developer/Adea/adea',
    ])
    expect(searchDiscoveredFolders(found, 'a')).toEqual([])
    expect(
      searchDiscoveredFolders(found, 'adea', { exclude: new Set(['/Users/me/Developer/Adea']) })
    ).toHaveLength(1)
  })
})

describe('resolvePastedPath (T3 Code)', () => {
  test('a pasted path replaces the query; typing does not', () => {
    expect(resolvePastedPath('ade', 'adea')).toBe('adea')
    expect(resolvePastedPath('search', "'/Users/me/My Code'")).toBe('/Users/me/My Code')
    expect(resolvePastedPath('~/', '~//Users/me/a\\ b')).toBe('/Users/me/a b')
    expect(resolvePastedPath('', 'hello world')).toBe('hello world')
  })
})

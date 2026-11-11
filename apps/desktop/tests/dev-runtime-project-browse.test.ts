// dev.project.browse: the project picker's folder typeahead (ported from T3 Code's
// WorkspaceEntries.browse). Directories only, prefix-filtered, hidden folders only on
// request, home-relative paths expanded, and nothing but names returned.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { browseFolders } from '../shell/src/dev-runtime/projects/browse'

let root: string

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'adea-browse-'))
  for (const name of ['adea', 'Agent-sim', 'cortana', '.config']) mkdirSync(path.join(root, name))
  writeFileSync(path.join(root, 'adea.txt'), 'not a folder')
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('dev.project.browse', () => {
  test('a trailing separator lists every folder, hidden ones included, sorted', async () => {
    const result = await browseFolders(`${root}/`)
    expect(result.parentPath).toBe(root)
    expect(result.entries.map((entry) => entry.name)).toEqual([
      '.config',
      'adea',
      'Agent-sim',
      'cortana',
    ])
    expect(result.entries[1]).toEqual({ name: 'adea', fullPath: path.join(root, 'adea') })
  })

  test('a partial name filters by case-insensitive prefix and skips files and hidden folders', async () => {
    const result = await browseFolders(path.join(root, 'a'))
    expect(result.entries.map((entry) => entry.name)).toEqual(['adea', 'Agent-sim'])
  })

  test('a dot prefix shows hidden folders', async () => {
    const result = await browseFolders(path.join(root, '.c'))
    expect(result.entries.map((entry) => entry.name)).toEqual(['.config'])
  })

  test('~/ expands to the home directory', async () => {
    const result = await browseFolders('~/co', { homeDirectory: root })
    expect(result.parentPath).toBe(root)
    expect(result.entries.map((entry) => entry.name)).toEqual(['cortana'])
  })

  test('a relative path or a missing folder is refused, a denied one lists nothing', async () => {
    await expect(browseFolders('projects/app')).rejects.toThrow('absolute path')
    await expect(browseFolders(`${root}/missing/`)).rejects.toThrow('no folder')
    const denied = await browseFolders(`${root}/`, {
      readDirectory: (async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' })
      }) as never,
    })
    expect(denied.entries).toEqual([])
  })
})

// dev.project.browse: the project picker's folder typeahead (ported from T3 Code's
// WorkspaceEntries.browse). Directories only, prefix-filtered, hidden folders only on
// request, home-relative paths expanded, and nothing but names returned.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { browseFolders, gitConfigRemotes } from '../shell/src/dev-runtime/projects/browse'
import { redactRemoteUrl } from '../shell/src/dev-runtime/repos/registry-store'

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

  test('a link to a folder is listed, a link to a file or to nothing is not', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'adea-browse-links-'))
    try {
      symlinkSync(path.join(root, 'adea'), path.join(home, 'code'), 'dir')
      symlinkSync(path.join(root, 'adea.txt'), path.join(home, 'code.txt'))
      symlinkSync(path.join(root, 'missing'), path.join(home, 'code-gone'))
      const result = await browseFolders('~/co', { homeDirectory: home })
      expect(result.entries).toEqual([{ name: 'code', fullPath: path.join(home, 'code') }])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('with remotes, a checkout carries its configured remotes, redacted', async () => {
    const clones = mkdtempSync(path.join(tmpdir(), 'adea-browse-remotes-'))
    try {
      mkdirSync(path.join(clones, 'control-plane', '.git'), { recursive: true })
      writeFileSync(
        path.join(clones, 'control-plane', '.git', 'config'),
        [
          '[core]',
          '\tbare = false',
          '[remote "origin"]',
          '\turl = git@gitlab.com:adea-ai/control-plane.git',
          '\tfetch = +refs/heads/*:refs/remotes/origin/*',
          '[remote "github"]',
          '\turl = https://user:token@github.com/Adea-AI/control-plane.git',
          '[branch "gitbutler/workspace"]',
          '\tremote = origin',
        ].join('\n')
      )
      mkdirSync(path.join(clones, 'notes'))
      const plain = await browseFolders(`${clones}/`)
      expect(plain.entries.every((entry) => !('remotes' in entry))).toBe(true)
      const result = await browseFolders(`${clones}/`, { remotes: true })
      const [plane, notes] = result.entries
      expect(notes).toEqual({ name: 'notes', fullPath: path.join(clones, 'notes') })
      expect(plane!.remotes).toEqual([
        {
          provider: 'gitlab',
          host: 'gitlab.com',
          ownerPath: 'adea-ai/control-plane',
          displayUrl: 'gitlab.com:adea-ai/control-plane',
        },
        {
          provider: 'github',
          host: 'github.com',
          ownerPath: 'Adea-AI/control-plane',
          displayUrl: 'https://github.com/Adea-AI/control-plane',
        },
      ])
      expect(JSON.stringify(plane)).not.toContain('token')
    } finally {
      rmSync(clones, { recursive: true, force: true })
    }
  })

  test('git config remotes: quoted values, comments, and other sections', () => {
    expect(
      gitConfigRemotes(
        [
          '# a comment',
          '[Remote "up stream"]',
          '  URL = "ssh://git@gitlab.com:22/adea-ai/ui.git" ; trailing',
          '[remote "origin"]',
          '  pushurl = git@example.com:x/y.git',
          '  url = https://gitlab.com/adea-ai/adea # comment',
          '[url "git@gitlab.com:"]',
          '  url = ignored',
        ].join('\n')
      )
    ).toEqual([
      { name: 'up stream', url: 'ssh://git@gitlab.com:22/adea-ai/ui.git' },
      { name: 'origin', url: 'https://gitlab.com/adea-ai/adea' },
    ])
  })

  test('a remote on a non-default ssh port keeps its provider', () => {
    expect(redactRemoteUrl('ssh://git@gitlab.com:22/adea-ai/ui.git').provider).toBe('gitlab')
  })
})

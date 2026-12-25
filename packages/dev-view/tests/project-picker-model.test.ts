// The project picker (T3 Code's add-project palette, ported): the names a pick gives a
// project, the search over authorized folders, the redacted remote a pasted URL
// becomes, and T3's folder-browse path helpers.
import { describe, expect, test } from 'bun:test'

import {
  clampProjectName,
  filterFolders,
  parseGitRemote,
  projectNameFromRemote,
  projectNameFromRepository,
} from '../src/sidebar/project-picker-model'
import { pickerErrorText } from '../src/sidebar/project-picker-errors'
import {
  appendBrowsePathSegment,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
  inferProjectTitleFromPath,
  normalizePastedCloneUrl,
} from '../src/sidebar/t3-browse-path'

const folder = (label: string, canonicalRoot: string) => ({
  id: label,
  label,
  kind: 'repository' as const,
  canonicalRoot,
  state: 'active',
})

const repositoryOf = (url: string) => {
  const remote = parseGitRemote(url)
  return remote && `${remote.ownerPath}/${remote.repository}`
}

describe('project picker model', () => {
  test('a pick names the project after its folder or repository', () => {
    expect(inferProjectTitleFromPath('/Users/me/Developer/adea/')).toBe('adea')
    expect(projectNameFromRepository('adea-ai/agent-sim')).toBe('agent-sim')
    expect(projectNameFromRepository('acme/widgets.git')).toBe('widgets')
    expect(clampProjectName(`  ${'x'.repeat(90)}  `)).toHaveLength(80)
  })

  test('folder search ranks label prefixes, then label matches, then path matches', () => {
    const rows = [
      folder('cortana', '/srv/cortana'),
      folder('my-adea', '/srv/my-adea'),
      folder('adea', '/srv/adea'),
      folder('ui', '/srv/adea-libs/ui'),
    ]
    expect(filterFolders(rows, 'adea').map((row) => row.label)).toEqual(['adea', 'my-adea', 'ui'])
    expect(filterFolders(rows, '').map((row) => row.label)).toEqual([
      'cortana',
      'my-adea',
      'adea',
      'ui',
    ])
    expect(filterFolders(rows, 'zzz')).toEqual([])
  })

  test('a pasted Git URL becomes redacted parts, and credentials are refused', () => {
    expect(parseGitRemote('https://github.com/adea-ai/ui.git')).toEqual({
      provider: 'github',
      host: 'github.com',
      ownerPath: 'adea-ai',
      repository: 'ui',
    })
    expect(parseGitRemote('git@gitlab.com:adea-ai/ade/adea.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      ownerPath: 'adea-ai/ade',
      repository: 'adea',
    })
    expect(parseGitRemote('ssh://git@git.example.com:2222/team/app.git')).toEqual({
      provider: 'other',
      host: 'ssh://git@git.example.com:2222',
      ownerPath: 'team',
      repository: 'app.git',
    })
    const other = parseGitRemote('https://git.example.com/team/app')!
    expect(projectNameFromRemote(other)).toBe('app')
    expect(parseGitRemote('https://token@github.com/a/b.git')).toBeUndefined()
    expect(parseGitRemote('https://github.com/a/b?x=1')).toBeUndefined()
    expect(parseGitRemote('http://github.com/a/b')).toBeUndefined()
    expect(parseGitRemote('https://github.com/only-owner')).toBeUndefined()
    expect(parseGitRemote('-uhttps://github.com/a/b')).toBeUndefined()
  })

  // Copied from the browser's address bar: the clone was of `o/r/tree/main`, named "main".
  test('the address of a page in a repository names that repository', () => {
    expect(repositoryOf('https://github.com/o/r/tree/main')).toBe('o/r')
    expect(repositoryOf('https://github.com/o/r/blob/main/src/app.ts')).toBe('o/r')
    expect(repositoryOf('https://github.com/o/r/issues')).toBe('o/r')
    expect(repositoryOf('https://gitlab.com/g/sub/r/-/tree/main')).toBe('g/sub/r')
    expect(repositoryOf('https://git.example.com/g/r/-/issues')).toBe('g/r')
    expect(repositoryOf('https://git.example.com/scm/team/app.git')).toBe('scm/team/app.git')
  })

  test('owner/repo shorthand reads as a GitHub URL (T3)', () => {
    expect(normalizePastedCloneUrl('adea-ai/ui')).toBe('https://github.com/adea-ai/ui.git')
    expect(normalizePastedCloneUrl('https://gitlab.com/a/b')).toBe('https://gitlab.com/a/b')
  })
})

describe('T3 folder browsing', () => {
  const entries = [
    { name: '.config', fullPath: '/u/.config' },
    { name: 'adea', fullPath: '/u/adea' },
    { name: 'agent-sim', fullPath: '/u/agent-sim' },
    { name: 'cortana', fullPath: '/u/cortana' },
  ]

  test('a typed path splits into the listed directory and the segment being typed', () => {
    expect(getFilesystemBrowsePath('~/Developer/ad')).toMatchObject({
      isBrowsing: true,
      directoryPath: '~/Developer/',
      filterQuery: 'ad',
    })
    expect(getFilesystemBrowsePath('/Users/me/')).toMatchObject({
      isBrowsing: true,
      directoryPath: '/Users/me/',
      filterQuery: '',
      parentPath: '/Users/',
      canBrowseUp: true,
    })
    expect(getFilesystemBrowsePath('adea').isBrowsing).toBe(false)
    // Whatever this computer runs: the folder can be on a Windows machine.
    expect(getFilesystemBrowsePath('C:\\code\\ad')).toMatchObject({
      isBrowsing: true,
      directoryPath: 'C:\\code\\',
      filterQuery: 'ad',
      parentPath: 'C:\\',
    })
    expect(appendBrowsePathSegment('~/Developer/ad', 'adea')).toBe('~/Developer/adea/')
  })

  test('entries filter by prefix, hide dot folders, and Tab completes', () => {
    expect(filterFilesystemBrowseEntries(entries, 'a').visibleEntries.map((e) => e.name)).toEqual([
      'adea',
      'agent-sim',
    ])
    expect(filterFilesystemBrowseEntries(entries, '.').visibleEntries).toHaveLength(1)
    expect(filterFilesystemBrowseEntries(entries, 'adea').exactEntry?.fullPath).toBe('/u/adea')
    const matches = filterFilesystemBrowseEntries(entries, 'a').visibleEntries
    expect(getFilesystemBrowseTabCompletion(matches, 'a')).toBeNull()
    expect(getFilesystemBrowseTabCompletion(matches.slice(0, 1), 'a')).toEqual({
      name: 'adea',
      isComplete: true,
    })
    expect(
      getFilesystemBrowseTabCompletion(
        [
          { name: 'cortana-app', fullPath: '' },
          { name: 'cortana-web', fullPath: '' },
        ],
        'c'
      )
    ).toEqual({ name: 'cortana-', isComplete: false })
  })
})

describe('pickerErrorText', () => {
  test('says a refusal in plain words, whatever the runtime called it', () => {
    expect(pickerErrorText({ code: 'unavailable', message: 'The runtime is unavailable.' })).toBe(
      'This machine is not answering. Try again in a moment.'
    )
    expect(
      pickerErrorText({
        code: 'not_git_repo',
        message: 'the path is a linked worktree, not a repository root',
      })
    ).toBe('That folder is a worktree. Pick the main folder of its repository.')
    expect(
      pickerErrorText({ code: 'not_found', message: 'the remote repository was not found' })
    ).toBe('The remote repository was not found')
    expect(
      pickerErrorText({ code: 'capability_unavailable', message: 'gh: not found' }, 'github')
    ).toContain('GitHub')
  })
})

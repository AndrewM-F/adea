// The service command-line tools Settings › Connections lists: found by a fixed name in the PATH
// and the usual install folders, never run.
import { describe, expect, test } from 'bun:test'

import { installedServiceClis } from '../shell/src/service-clis'

describe('service command-line tools', () => {
  test('lists what is installed, from the PATH and the usual install folders', () => {
    const present = new Set([
      '/custom/bin/gh',
      '/opt/homebrew/bin/glab',
      '/Users/a/.local/bin/flyctl',
      '/usr/bin/git',
    ])
    expect(
      installedServiceClis({
        path: '/custom/bin:relative/bin',
        home: '/Users/a',
        isFile: (path) => present.has(path),
      })
    ).toEqual([
      { id: 'git', label: 'Git', command: 'git' },
      { id: 'github', label: 'GitHub', command: 'gh' },
      { id: 'gitlab', label: 'GitLab', command: 'glab' },
      { id: 'flydotio', label: 'Fly.io', command: 'flyctl' },
    ])
  })

  test('lists nothing when nothing is installed', () => {
    expect(installedServiceClis({ path: '', home: '/Users/a', isFile: () => false })).toEqual([])
  })
})

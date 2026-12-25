// CLI resolution for GUI-process spawns: a Dock-launched app inherits
// launchd's minimal PATH, so user-installed CLIs (Homebrew above all) must be
// found through the candidate directories, with PATH still winning first.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test } from 'bun:test'

import { resolveCliExecutable } from '../shell/src/dev-runtime/worktrees/git-run'

describe('resolveCliExecutable', () => {
  const savedPath = process.env.PATH
  const savedHome = process.env.HOME
  const dirs: string[] = []

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'adea-cli-resolution-'))
    dirs.push(dir)
    return dir
  }

  afterEach(() => {
    process.env.PATH = savedPath
    process.env.HOME = savedHome
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  test('a PATH hit wins over the candidate directories', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'fake-cli'), '#!/bin/sh\n')
    chmodSync(join(dir, 'fake-cli'), 0o755)
    const home = tempDir()
    mkdirSync(join(home, '.local/bin'), { recursive: true })
    writeFileSync(join(home, '.local/bin/fake-cli'), '#!/bin/sh\n')
    chmodSync(join(home, '.local/bin/fake-cli'), 0o755)
    process.env.PATH = dir
    process.env.HOME = home
    expect(resolveCliExecutable('fake-cli')).toBe(join(dir, 'fake-cli'))
  })

  test('a Homebrew-missing PATH falls through to the home-relative candidates', () => {
    const home = tempDir()
    mkdirSync(join(home, '.local/bin'), { recursive: true })
    writeFileSync(join(home, '.local/bin/fake-cli'), '#!/bin/sh\n')
    chmodSync(join(home, '.local/bin/fake-cli'), 0o755)
    process.env.PATH = ''
    process.env.HOME = home
    expect(resolveCliExecutable('fake-cli')).toBe(join(home, '.local/bin', 'fake-cli'))
  })

  test('an unknown executable resolves to null so the spawn ENOENT stays typed', () => {
    process.env.PATH = ''
    process.env.HOME = tempDir()
    expect(resolveCliExecutable('definitely-not-installed-cli')).toBeNull()
  })

  test('a relative PATH entry is skipped on every platform', () => {
    const seen: string[] = []
    const record = (path: string) => {
      seen.push(path)
      return false
    }
    resolveCliExecutable('git', { PATH: '.:tools:/opt/tools' }, 'linux', record)
    expect(seen.every((path) => path.startsWith('/'))).toBe(true)
    expect(seen).toContain('/opt/tools/git')
    seen.length = 0
    const env = { Path: '.;tools;C:\\tools', PATHEXT: '.EXE' }
    resolveCliExecutable('git', env, 'win32', record)
    expect(seen).toEqual(['C:\\tools\\git.exe'])
  })

  test('a copy without its execute bit is skipped, as a shell skips it', () => {
    // A Homebrew keg whose git lost its execute bit: the shell runs the next git on PATH, and so
    // must ADEA, or every git child fails with EACCES ("Git is installed but did not answer").
    if (process.platform === 'win32') return
    const broken = tempDir()
    writeFileSync(join(broken, 'fake-cli'), '#!/bin/sh\n')
    chmodSync(join(broken, 'fake-cli'), 0o644)
    const working = tempDir()
    writeFileSync(join(working, 'fake-cli'), '#!/bin/sh\n')
    chmodSync(join(working, 'fake-cli'), 0o755)
    process.env.PATH = `${broken}:${working}`
    process.env.HOME = tempDir()
    expect(resolveCliExecutable('fake-cli')).toBe(join(working, 'fake-cli'))
  })
})

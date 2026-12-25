// Dec 11: a new session's harness opened on its "trust this folder?" prompt. ADEA writes the trust
// record each harness writes itself when the person accepts it, for the session's own folder only,
// keeping every other key, and never overriding a folder the person chose not to trust.
import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { claudeWorkspaceTrusted } from '../shell/src/dev-runtime/harness/claude-workspace-trust'
import {
  codexTrustedConfig,
  trustHarnessFolder,
} from '../shell/src/dev-runtime/harness/folder-trust'

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'adea-folder-trust-')))
  const home = join(root, 'home')
  const folder = join(root, 'projects', 'app')
  mkdirSync(home, { recursive: true })
  mkdirSync(folder, { recursive: true })
  return { root, home, folder, env: { HOME: home } }
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as unknown

describe('Claude Code', () => {
  test('trusts the folder in ~/.claude.json and keeps every other key', () => {
    const { home, folder, env } = fixture()
    const config = join(home, '.claude.json')
    writeFileSync(
      config,
      JSON.stringify({
        userID: 'abc',
        oauthAccount: { emailAddress: 'kept' },
        projects: { '/elsewhere': { hasTrustDialogAccepted: false }, [folder]: { history: [1] } },
      })
    )
    chmodSync(config, 0o600)
    expect(claudeWorkspaceTrusted(folder, env)).toBe(false)
    trustHarnessFolder({ family: 'claude-code', folder, env })
    expect(readJson(config)).toEqual({
      userID: 'abc',
      oauthAccount: { emailAddress: 'kept' },
      projects: {
        '/elsewhere': { hasTrustDialogAccepted: false },
        [folder]: { history: [1], hasTrustDialogAccepted: true },
      },
    })
    expect(statSync(config).mode & 0o777).toBe(0o600)
    expect(claudeWorkspaceTrusted(folder, env)).toBe(true)
  })

  test('uses CLAUDE_CONFIG_DIR, and creates the file when Claude has none yet', () => {
    const { root, folder } = fixture()
    const dir = join(root, 'claude-config')
    const env = { HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: dir }
    trustHarnessFolder({ family: 'claude-code', folder, env })
    expect(readJson(join(dir, '.claude.json'))).toEqual({
      projects: { [folder]: { hasTrustDialogAccepted: true } },
    })
    expect(statSync(join(dir, '.claude.json')).mode & 0o777).toBe(0o600)
  })

  test('writes through a symlinked config instead of replacing the link', () => {
    const { root, home, folder, env } = fixture()
    const real = join(root, 'dotfiles.json')
    writeFileSync(real, '{}')
    symlinkSync(real, join(home, '.claude.json'))
    trustHarnessFolder({ family: 'claude-code', folder, env })
    expect(readJson(real)).toEqual({ projects: { [folder]: { hasTrustDialogAccepted: true } } })
  })

  test('a config it cannot read back is left exactly as it was', () => {
    const { home, folder, env } = fixture()
    const config = join(home, '.claude.json')
    writeFileSync(config, '{ not json')
    expect(() => trustHarnessFolder({ family: 'claude-code', folder, env })).not.toThrow()
    expect(readFileSync(config, 'utf8')).toBe('{ not json')
  })
})

describe('Codex', () => {
  test('adds a trusted project table after the existing config, once', () => {
    const { home, folder, env } = fixture()
    const config = join(home, '.codex', 'config.toml')
    mkdirSync(join(home, '.codex'))
    writeFileSync(config, 'model = "gpt"\n\n[mcp_servers.x]\ncommand = "y"\n')
    trustHarnessFolder({ family: 'codex', folder, env })
    trustHarnessFolder({ family: 'codex', folder, env })
    expect(readFileSync(config, 'utf8')).toBe(
      `model = "gpt"\n\n[mcp_servers.x]\ncommand = "y"\n\n[projects."${folder}"]\ntrust_level = "trusted"\n`
    )
  })

  test('respects CODEX_HOME and creates the config when there is none', () => {
    const { root, folder } = fixture()
    const env = { HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex-home') }
    trustHarnessFolder({ family: 'codex', folder, env })
    expect(readFileSync(join(root, 'codex-home', 'config.toml'), 'utf8')).toBe(
      `[projects."${folder}"]\ntrust_level = "trusted"\n`
    )
  })

  test("trusts a linked worktree's repository too, which Codex looks it up by", () => {
    const { root, home, env } = fixture()
    const repo = join(root, 'repo')
    const worktree = join(root, 'worktrees', 'feature')
    mkdirSync(join(repo, '.git', 'worktrees', 'feature'), { recursive: true })
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'feature')}\n`)
    writeFileSync(
      join(repo, '.git', 'worktrees', 'feature', 'gitdir'),
      `${join(worktree, '.git')}\n`
    )
    trustHarnessFolder({ family: 'codex', folder: worktree, env })
    const text = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
    expect(text).toContain(`[projects."${worktree}"]\ntrust_level = "trusted"`)
    expect(text).toContain(`[projects."${repo}"]\ntrust_level = "trusted"`)
  })

  test('a folder counts as a worktree only of a repository that names it back', () => {
    const { root, home, env } = fixture()
    const repo = join(root, 'repo')
    const folder = join(root, 'folder')
    const entry = join(repo, '.git', 'worktrees', 'feature')
    mkdirSync(entry, { recursive: true })
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '.git'), `gitdir: ${entry}\n`)
    const claude = join(home, '.claude.json')
    writeFileSync(
      claude,
      JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } })
    )
    const check = (linked: boolean) => {
      rmSync(join(home, '.codex'), { recursive: true, force: true })
      trustHarnessFolder({ family: 'codex', folder, env })
      const text = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
      expect(text).toContain(`[projects."${folder}"]`)
      expect(text.includes(`[projects."${repo}"]`)).toBe(linked)
      expect(claudeWorkspaceTrusted(folder, env)).toBe(linked)
    }
    check(false)
    // The entry names another worktree.
    writeFileSync(join(entry, 'gitdir'), `${join(root, 'other', '.git')}\n`)
    check(false)
    // Git can also write the link relative to the entry.
    writeFileSync(join(entry, 'gitdir'), '../../../../folder/.git\n')
    check(true)
  })

  test.each([
    ['a bare repository', ['code', 'repo.git', 'worktrees', 'feature']],
    ['a submodule', ['code', '.git', 'modules', 'sub', 'worktrees', 'feature']],
    ['the folder itself', ['code', 'feature', 'worktrees', 'feature']],
  ])('a worktree entry kept in %s trusts the folder alone', (_name, parts) => {
    const { root, home, env } = fixture()
    const folder = join(root, 'code', 'feature')
    const entry = join(root, ...parts)
    mkdirSync(entry, { recursive: true })
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '.git'), `gitdir: ${entry}\n`)
    writeFileSync(join(entry, 'gitdir'), `${join(folder, '.git')}\n`)
    trustHarnessFolder({ family: 'codex', folder, env })
    const text = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
    expect(text.match(/^\[projects\..*\]$/gm)).toEqual([`[projects."${folder}"]`])
  })

  test('a folder the person chose not to trust, or an inline projects table, is left alone', () => {
    const untrusted = '[projects."/a"]\ntrust_level = "untrusted"\n'
    expect(codexTrustedConfig(untrusted, '/a')).toBeUndefined()
    expect(codexTrustedConfig('projects = { "/b" = {} }\n', '/a')).toBeUndefined()
    // A table without a level gets one, right under its header.
    expect(codexTrustedConfig('[projects."/a"]\nnote = 1\n', '/a')).toBe(
      '[projects."/a"]\ntrust_level = "trusted"\nnote = 1\n'
    )
    // Quotes and backslashes are escaped as TOML requires.
    expect(codexTrustedConfig('', '/a "b"\\c')).toBe(
      '[projects."/a \\"b\\"\\\\c"]\ntrust_level = "trusted"\n'
    )
  })
})

describe('Gemini CLI', () => {
  test('adds the folder to trustedFolders.json, never over an answer already recorded', () => {
    const { home, folder, env } = fixture()
    const file = join(home, '.gemini', 'trustedFolders.json')
    mkdirSync(join(home, '.gemini'))
    writeFileSync(file, JSON.stringify({ '/no': 'DO_NOT_TRUST' }))
    trustHarnessFolder({ family: 'gemini', folder, env })
    trustHarnessFolder({ family: 'gemini', folder: '/no', env })
    expect(readJson(file)).toEqual({ '/no': 'DO_NOT_TRUST', [folder]: 'TRUST_FOLDER' })
  })
})

test('other harnesses and relative folders write nothing', () => {
  const { home, folder, env } = fixture()
  trustHarnessFolder({ family: 'pi', folder, env })
  trustHarnessFolder({ family: undefined, folder, env })
  trustHarnessFolder({ family: 'claude-code', folder: 'relative/path', env })
  expect(() => statSync(join(home, '.claude.json'))).toThrow()
})

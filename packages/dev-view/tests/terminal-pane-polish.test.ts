// Terminal pane polish: the shell named beside "Terminal" in the pane's top bar, the project's
// command history behind the command input's inline suggestion, the ghost drawn where it can be
// seen, the copy cursor on the folder and branch chips, and Commands inside the terminal in the
// Terminal font.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ShellProfile } from '@adea-ai/types/dev-runtime'

import {
  profileShellName,
  reportTerminalShell,
  shellBasename,
  terminalShellName,
} from '../src/terminal/terminal-shells'
import {
  MAX_PROJECT_COMMANDS,
  MAX_PROJECTS,
  addProjectCommand,
  parseCommandHistories,
  projectCommandHistory,
  rememberProjectCommand,
  resetCommandHistoryForTests,
} from '../src/terminal/command-history'
import { inlineSuggestion } from '../src/terminal/completions'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const profile = (id: string, path: string, login = false): ShellProfile => ({
  id,
  scope,
  label: path.slice(path.lastIndexOf('/') + 1),
  argv: [path, '-l'],
  envAllowlistKeys: [],
  builtin: true,
  version: 1,
  ...(login ? { login: true } : {}),
})

describe('shell name in the pane top bar', () => {
  test('a program path reads as the shell name', () => {
    expect(shellBasename('/bin/zsh')).toBe('zsh')
    expect(shellBasename('/opt/homebrew/bin/fish')).toBe('fish')
    expect(shellBasename('-bash')).toBe('bash')
    expect(shellBasename('C:/Program Files/PowerShell/7/pwsh.exe')).toBe('pwsh')
    expect(shellBasename('C:\\WINDOWS\\system32\\cmd.exe')).toBe('cmd')
  })

  test('the profile the terminal started with names it; an older host falls back to login', () => {
    const profiles = [profile('zsh', '/bin/zsh', true), profile('bash', '/opt/homebrew/bin/bash')]
    expect(profileShellName(profiles, 'bash')).toBe('bash')
    expect(profileShellName(profiles, undefined)).toBe('zsh')
    expect(profileShellName(profiles, 'gone')).toBeUndefined()
    expect(profileShellName([], undefined)).toBeUndefined()
  })

  test('a pane reports its shell by terminal and clears it on close', () => {
    reportTerminalShell('t-1', 'zsh')
    expect(terminalShellName('t-1')).toBe('zsh')
    expect(terminalShellName('t-2')).toBeUndefined()
    expect(terminalShellName(undefined)).toBeUndefined()
    reportTerminalShell('t-1', undefined)
    expect(terminalShellName('t-1')).toBeUndefined()
  })
})

describe('project command history', () => {
  test('commands are kept newest first, once each, per project', () => {
    let histories = addProjectCommand(new Map(), 'p', 'git status')
    histories = addProjectCommand(histories, 'p', 'bun test')
    histories = addProjectCommand(histories, 'p', 'git status')
    histories = addProjectCommand(histories, 'q', 'ls')
    expect(histories.get('p')).toEqual(['git status', 'bun test'])
    expect(histories.get('q')).toEqual(['ls'])
  })

  test('each list and the number of projects are capped, least recently used going first', () => {
    let histories: ReturnType<typeof addProjectCommand> = new Map()
    for (let index = 0; index < MAX_PROJECT_COMMANDS + 5; index++)
      histories = addProjectCommand(histories, 'p', `echo ${index}`)
    expect(histories.get('p')).toHaveLength(MAX_PROJECT_COMMANDS)
    for (let index = 0; index < MAX_PROJECTS; index++)
      histories = addProjectCommand(histories, `other-${index}`, 'ls')
    expect(histories.size).toBe(MAX_PROJECTS)
    expect(histories.has('p')).toBe(false)
  })

  test('a damaged record reads as empty or keeps only its good lists', () => {
    expect(parseCommandHistories('{').size).toBe(0)
    expect(parseCommandHistories('[]').size).toBe(0)
    const parsed = parseCommandHistories(
      JSON.stringify({ p: ['git status', 3, ''], q: 'ls', r: [] })
    )
    expect([...parsed.entries()]).toEqual([['p', ['git status']]])
  })

  test('a new terminal of the project suggests what an earlier one ran', () => {
    const stored = new Map<string, string>()
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    }
    resetCommandHistoryForTests(storage)
    rememberProjectCommand('project-1', 'bun run test:unit')
    rememberProjectCommand('project-1', '  ')
    expect(projectCommandHistory('project-1')).toEqual(['bun run test:unit'])
    expect(projectCommandHistory('project-2')).toEqual([])
    // Kept on the device: a later page load reads it back.
    resetCommandHistoryForTests(storage)
    const history = projectCommandHistory('project-1')
    expect(inlineSuggestion('bun r', history)).toBe('un test:unit')
    resetCommandHistoryForTests()
  })
})

describe('terminal pane styles', () => {
  const css = readFileSync(join(import.meta.dir, '../src/terminal/terminal-pane.css'), 'utf8')
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`)
    expect(start).toBeGreaterThanOrEqual(0)
    return css.slice(start, css.indexOf('}', start))
  }

  test('the suggestion is drawn over the textarea, whose background would hide it', () => {
    expect(rule('.dev-terminal-command-ghost')).toContain('z-index: 1')
    expect(rule('.dev-terminal-command-ghost')).toContain('pointer-events: none')
  })

  test('the folder and branch chips use a copy cursor, falling back to the system one', () => {
    const chip = rule('.dev-terminal-chip--expanding > button')
    expect(chip).toMatch(/cursor:\s*url\("data:image\/svg\+xml,[^"]+"\)\s+\d+ \d+,\s*copy;/)
  })

  test('commands inside the terminal wear the Terminal font, not the Code font', () => {
    expect(rule('.dev-terminal-pane code')).toContain('font-family: var(--dev-terminal-font)')
    expect(css).toContain('--dev-terminal-font: var(--font-terminal,')
  })
})

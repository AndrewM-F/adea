import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultOpenArgv } from '../shell/src/default-open'

const root = mkdtempSync(join(tmpdir(), 'adea-default-open-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function file(name: string, mode = 0o644): string {
  const path = join(root, name)
  writeFileSync(path, '')
  chmodSync(path, mode)
  return path
}

function folder(name: string): string {
  const path = join(root, name)
  mkdirSync(path)
  return path
}

describe('opening a worktree path with the default app', () => {
  test('opens documents and folders', () => {
    for (const path of [file('notes.md'), file('photo.PNG'), file('LICENSE'), folder('src')]) {
      expect(defaultOpenArgv(path, 'darwin')).toEqual(['open', path])
      expect(defaultOpenArgv(path, 'linux')).toEqual(['xdg-open', path])
    }
  })

  test('opens a known document on a mount that marks every file executable', () => {
    for (const path of [file('README.md', 0o777), file('a.png', 0o777)]) {
      expect(defaultOpenArgv(path, 'darwin')).toEqual(['open', path])
      expect(defaultOpenArgv(path, 'linux')).toEqual(['xdg-open', path])
    }
    const source = file('main.ts', 0o777)
    expect(defaultOpenArgv(source, 'darwin')).toEqual(['open', '-R', source])
    expect(defaultOpenArgv(source, 'linux')).toEqual(['xdg-open', source])
  })

  test('shows a file that would run in the file manager instead of opening it', () => {
    for (const path of [
      file('setup.command'),
      file('Setup.TERMINAL'),
      file('tool.desktop'),
      file('build', 0o755),
      file('build.sh', 0o755),
      file('release.v2', 0o755),
      file('site.url'),
      file('team.mobileconfig'),
      file('tool.deb'),
    ]) {
      expect(defaultOpenArgv(path, 'darwin')).toEqual(['open', '-R', path])
      expect(defaultOpenArgv(path, 'linux')).toEqual(['xdg-open', root])
    }
  })

  test('shows a folder macOS would start as an app, and opens it elsewhere', () => {
    const path = folder('project.app')
    expect(defaultOpenArgv(path, 'darwin')).toEqual(['open', '-R', path])
    expect(defaultOpenArgv(path, 'linux')).toEqual(['xdg-open', path])
  })
})

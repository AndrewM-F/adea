// The terminal apps a worktree can open in: found by bundle name on macOS only, opened by the fixed
// argv `open -a <bundle> <folder>` (the editors' hand-off), and reachable only by an id in the table.
import { describe, expect, test } from 'bun:test'

import { openInEditorArgv } from '../shell/src/external-editors'
import {
  externalTerminalBundle,
  installedExternalTerminals,
  openInTerminalArgv,
} from '../shell/src/external-terminals'

const present = new Set([
  '/System/Applications/Utilities/Terminal.app',
  '/Users/a/Applications/Ghostty.app',
])
const lookup = {
  platform: 'darwin',
  roots: ['/Applications', '/Users/a/Applications', '/System/Applications/Utilities'],
  exists: (path: string) => present.has(path),
}

describe('external terminals', () => {
  test("lists the installed terminals from every application folder, in the table's order", () => {
    expect(installedExternalTerminals(lookup).map(({ id, label }) => ({ id, label }))).toEqual([
      { id: 'terminal', label: 'Terminal' },
      { id: 'ghostty', label: 'Ghostty' },
    ])
  })

  test('finds Apple’s Terminal among the system utilities, and a bundle by id only', () => {
    expect(externalTerminalBundle('terminal', lookup)).toBe(
      '/System/Applications/Utilities/Terminal.app'
    )
    expect(externalTerminalBundle('iterm', lookup)).toBeUndefined()
    expect(externalTerminalBundle('../../usr/bin/env', lookup)).toBeUndefined()
    expect(externalTerminalBundle('Terminal.app', lookup)).toBeUndefined()
  })

  test('offers no bundle off macOS (Linux has its own table, linux-apps.ts)', () => {
    expect(installedExternalTerminals({ ...lookup, platform: 'win32' })).toEqual([])
    expect(externalTerminalBundle('ghostty', { ...lookup, platform: 'linux' })).toBeUndefined()
    expect(externalTerminalBundle('terminal', { ...lookup, platform: 'win32' })).toBeUndefined()
  })

  test('opens through the same fixed argv as an editor, with the folder as one argument', () => {
    expect(openInEditorArgv('/Applications/Ghostty.app', '/work/a b; rm -rf')).toEqual([
      'open',
      '-a',
      '/Applications/Ghostty.app',
      '/work/a b; rm -rf',
    ])
  })

  test('opens at a folder, and at the folder a file is in', () => {
    const app = '/Applications/Ghostty.app'
    expect(openInTerminalArgv(app, import.meta.dir)).toEqual(['open', '-a', app, import.meta.dir])
    expect(openInTerminalArgv(app, import.meta.path)).toEqual(['open', '-a', app, import.meta.dir])
  })

  test('with the default folders it finds nothing here that is not on disk', () => {
    for (const entry of installedExternalTerminals({ platform: 'darwin' }))
      expect(externalTerminalBundle(entry.id, { platform: 'darwin' })).toBeDefined()
  })
})

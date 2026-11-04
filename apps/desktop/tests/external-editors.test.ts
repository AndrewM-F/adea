// The editors a worktree can open in: found by bundle name on macOS only, opened by the fixed argv
// `open -a <bundle> <path>`, and reachable only by an id in the table.
import { describe, expect, test } from 'bun:test'

import {
  externalEditorBundle,
  installedExternalEditors,
  openInEditorArgv,
} from '../shell/src/external-editors'

const present = new Set(['/Applications/Cursor.app', '/Users/a/Applications/Zed.app'])
const lookup = {
  platform: 'darwin',
  roots: ['/Applications', '/Users/a/Applications'],
  exists: (path: string) => present.has(path),
}

describe('external editors', () => {
  test('lists the installed editors from both application folders, in the table order', () => {
    expect(installedExternalEditors(lookup)).toEqual([
      { id: 'cursor', label: 'Cursor' },
      { id: 'zed', label: 'Zed' },
    ])
  })

  test('finds a bundle by id and nothing else', () => {
    expect(externalEditorBundle('zed', lookup)).toBe('/Users/a/Applications/Zed.app')
    expect(externalEditorBundle('vscode', lookup)).toBeUndefined()
    expect(externalEditorBundle('../../usr/bin/env', lookup)).toBeUndefined()
    expect(externalEditorBundle('Cursor.app', lookup)).toBeUndefined()
  })

  test('offers nothing off macOS', () => {
    expect(installedExternalEditors({ ...lookup, platform: 'linux' })).toEqual([])
    expect(externalEditorBundle('cursor', { ...lookup, platform: 'win32' })).toBeUndefined()
  })

  test('opens through a fixed argv with the path as one argument', () => {
    expect(openInEditorArgv('/Applications/Cursor.app', '/work/a b; rm -rf')).toEqual([
      'open',
      '-a',
      '/Applications/Cursor.app',
      '/work/a b; rm -rf',
    ])
  })
})

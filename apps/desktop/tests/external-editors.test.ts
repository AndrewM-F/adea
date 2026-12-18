// The editors a worktree can open in: found by bundle name on macOS only, opened by the fixed argv
// `open -a <bundle> <path>`, and reachable only by an id in the table.
import { describe, expect, test } from 'bun:test'

import {
  externalEditorBundle,
  installedExternalEditors,
  normalizeFileExtension,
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

  test('finds an editor under any of its bundle names, a stable build first', () => {
    const names = new Set([
      '/Applications/Zed Preview.app',
      '/Users/a/Applications/IntelliJ IDEA CE.app',
      '/Users/a/Applications/Visual Studio Code.app',
      '/Applications/Visual Studio Code - Insiders.app',
    ])
    const options = { ...lookup, exists: (path: string) => names.has(path) }
    expect(installedExternalEditors(options)).toEqual([
      { id: 'vscode', label: 'Visual Studio Code' },
      { id: 'zed', label: 'Zed' },
      { id: 'intellij', label: 'IntelliJ IDEA' },
    ])
    expect(externalEditorBundle('vscode', options)).toBe(
      '/Users/a/Applications/Visual Studio Code.app'
    )
    expect(externalEditorBundle('zed', options)).toBe('/Applications/Zed Preview.app')
  })

  test('offers no bundle off macOS and Linux', () => {
    expect(installedExternalEditors({ ...lookup, platform: 'win32' })).toEqual([])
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

  test('normalises a file type and refuses anything that is not one', () => {
    expect(normalizeFileExtension('.TS')).toBe('ts')
    expect(normalizeFileExtension(' md ')).toBe('md')
    expect(normalizeFileExtension('c++')).toBe('c++')
    for (const bad of ['', '.', 'a b', '../x', 'x/y', 'a'.repeat(17), 7, undefined])
      expect(normalizeFileExtension(bad)).toBeUndefined()
  })
})

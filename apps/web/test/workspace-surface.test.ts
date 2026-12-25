import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { topBarNamesView, workspaceSurface } from '../src/lib/workspace-surface'

describe('workspace surface', () => {
  test('exactly one surface: Home, the App Library or the workspace view', () => {
    expect(workspaceSurface({ home: true, library: false })).toBe('home')
    expect(workspaceSurface({ home: false, library: true })).toBe('library')
    expect(workspaceSurface({ home: false, library: false })).toBe('workspace')
    // The library still shows when every app is disabled, even with Home requested.
    expect(workspaceSurface({ home: true, library: true })).toBe('library')
  })

  test('the top bar names the open conversation only while its view is on screen', () => {
    expect(topBarNamesView({ surface: 'workspace', designer: false })).toBe(true)
    expect(topBarNamesView({ surface: 'home', designer: false })).toBe(false)
    expect(topBarNamesView({ surface: 'library', designer: false })).toBe(false)
    expect(topBarNamesView({ surface: 'workspace', designer: true })).toBe(false)
  })

  test('the navigation mounts Home and the App Library only for their own surface', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const home = source.indexOf('app={homeApp}')
    const library = source.indexOf('app={libraryApp}')
    expect(home - source.lastIndexOf("<Show when={surface() === 'home'}>", home)).toBeLessThan(120)
    // The App Library sits in the workspace view's fallback, behind its own guard,
    // so Home being open (the workspace view hidden) never mounts it.
    const guard = source.lastIndexOf("<Show when={surface() === 'library'}>", library)
    expect(guard).toBeGreaterThan(source.lastIndexOf("when={surface() === 'workspace'}", library))
    expect(library - guard).toBeLessThan(120)
  })

  test('Home gets the live sources, answers and clicks from the navigation’s home service', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const start = source.indexOf('    home: {')
    const home = source.slice(start, source.indexOf('\n    },\n', start))
    for (const field of [
      'return homeLiveData()',
      'return homePending()',
      'answerHome(',
      'openApproval:',
      'openRow:',
      'get storageScope()',
      'hostFor:',
    ])
      expect(home).toContain(field)
  })
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { workspaceSurface } from '../src/lib/workspace-surface'

describe('workspace surface', () => {
  test('exactly one surface: Home, the App Library or the workspace view', () => {
    expect(workspaceSurface({ home: true, library: false })).toBe('home')
    expect(workspaceSurface({ home: false, library: true })).toBe('library')
    expect(workspaceSurface({ home: false, library: false })).toBe('workspace')
    // The library still shows when every app is disabled, even with Home requested.
    expect(workspaceSurface({ home: true, library: true })).toBe('library')
  })

  test('the navigation mounts Home and the App Library only for their own surface', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const home = source.indexOf('<HomeView')
    const library = source.indexOf('<AppLibraryPage')
    expect(source.lastIndexOf("<Show when={surface() === 'home'}>", home)).toBeGreaterThan(-1)
    // The App Library sits in the workspace view's fallback, behind its own guard,
    // so Home being open (the workspace view hidden) never mounts it.
    const guard = source.lastIndexOf("<Show when={surface() === 'library'}>", library)
    expect(guard).toBeGreaterThan(source.lastIndexOf("when={surface() === 'workspace'}", library))
    expect(library - guard).toBeLessThan(80)
  })

  test('Home gets the live sources, answers and clicks from the navigation', () => {
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/components/workspace-navigation.tsx'),
      'utf8'
    )
    const home = source.slice(
      source.indexOf('<HomeView'),
      source.indexOf('/>', source.indexOf('<HomeView'))
    )
    for (const prop of [
      'data={homeLiveData()}',
      'onAnswer={answerHome}',
      'onOpenApproval=',
      'onOpenRow=',
      'storageScope=',
    ])
      expect(home).toContain(prop)
  })
})

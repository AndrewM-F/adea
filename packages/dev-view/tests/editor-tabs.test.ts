/*
 * Editor tabs (dev view): preview tabs, pinning, dirty tabs that never get replaced, closing and
 * cycling, and the recent-files list quick open reads.
 */
import { describe, expect, test } from 'bun:test'

import {
  EMPTY_EDITOR_TABS,
  activateEditorTab,
  activeEditorTab,
  closeEditorTab,
  cycleEditorTab,
  editorTabKey,
  openEditorTab,
  pinEditorTab,
  rememberRecentFile,
  renameEditorTabs,
  setEditorTabDirty,
  type EditorTabFile,
} from '../src/editor/editor-tabs'

function file(relativePath: string): EditorTabFile {
  return {
    worktreeId: 'wt-1',
    generation: 1,
    rootIdentity: { mtimeNs: '1', size: '1' },
    relativePath,
    identity: { mtimeNs: '2', size: '3' },
  }
}

const key = (relativePath: string) => editorTabKey(file(relativePath))
const paths = (state: typeof EMPTY_EDITOR_TABS) => state.tabs.map((tab) => tab.file.relativePath)

describe('editor tabs', () => {
  test('a preview tab is replaced in place by the next opened file', () => {
    let state = openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'))
    expect(state.tabs[0]?.preview).toBe(true)
    state = openEditorTab(state, file('b.ts'))
    expect(paths(state)).toEqual(['b.ts'])
    expect(state.activeKey).toBe(key('b.ts'))
  })

  test('pinned tabs stay, and a new pinned tab lands after the active one', () => {
    let state = openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'), { pin: true })
    state = openEditorTab(state, file('b.ts'), { pin: true })
    state = activateEditorTab(state, key('a.ts'))
    state = openEditorTab(state, file('c.ts'), { pin: true })
    expect(paths(state)).toEqual(['a.ts', 'c.ts', 'b.ts'])
    expect(state.tabs.every((tab) => !tab.preview)).toBe(true)
  })

  test('opening the preview file again, or a double click, pins it', () => {
    let state = openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'))
    state = openEditorTab(state, file('a.ts'), { pin: true })
    expect(state.tabs[0]?.preview).toBe(false)
    state = openEditorTab(state, file('b.ts'))
    expect(pinEditorTab(state, key('b.ts')).tabs[1]?.preview).toBe(false)
    expect(pinEditorTab(state, key('a.ts'))).toBe(state)
  })

  test('an edit pins the preview tab, so the next file never throws edits away', () => {
    let state = openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'))
    state = setEditorTabDirty(state, key('a.ts'), true)
    expect(state.tabs[0]).toMatchObject({ preview: false, dirty: true })
    state = openEditorTab(state, file('b.ts'))
    expect(paths(state)).toEqual(['a.ts', 'b.ts'])
    expect(setEditorTabDirty(state, key('a.ts'), true)).toBe(state)
    state = setEditorTabDirty(state, key('a.ts'), false)
    expect(state.tabs.some((tab) => tab.dirty)).toBe(false)
  })

  test('a line opens with a fresh reveal each time, so the same line can be shown again', () => {
    let state = openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'), { line: 4, column: 2 })
    const first = activeEditorTab(state)?.reveal
    expect(first).toMatchObject({ line: 4, column: 2 })
    state = openEditorTab(state, file('a.ts'), { line: 4 })
    const second = activeEditorTab(state)?.reveal
    expect(second).toMatchObject({ line: 4, column: 1 })
    expect(second?.serial).toBeGreaterThan(first?.serial ?? 0)
  })

  test('closing the active tab activates its right neighbour, else its left one', () => {
    let state = EMPTY_EDITOR_TABS
    for (const path of ['a.ts', 'b.ts', 'c.ts'])
      state = openEditorTab(state, file(path), { pin: true })
    state = activateEditorTab(state, key('b.ts'))
    state = closeEditorTab(state, key('b.ts'))
    expect(state.activeKey).toBe(key('c.ts'))
    state = closeEditorTab(state, key('c.ts'))
    expect(state.activeKey).toBe(key('a.ts'))
    state = closeEditorTab(state, key('a.ts'))
    expect(state).toEqual(EMPTY_EDITOR_TABS)
    expect(closeEditorTab(state, key('zzz.ts'))).toBe(state)
  })

  test('Ctrl+Tab cycles and wraps', () => {
    let state = EMPTY_EDITOR_TABS
    for (const path of ['a.ts', 'b.ts', 'c.ts'])
      state = openEditorTab(state, file(path), { pin: true })
    expect(cycleEditorTab(state, 1).activeKey).toBe(key('a.ts'))
    expect(cycleEditorTab(state, -1).activeKey).toBe(key('b.ts'))
    const one = openEditorTab(EMPTY_EDITOR_TABS, file('a.ts'))
    expect(cycleEditorTab(one, 1)).toBe(one)
  })

  test('recent files keep the latest first, without repeats, capped', () => {
    let recent: readonly string[] = []
    for (const path of ['a', 'b', 'a', 'c']) recent = rememberRecentFile(recent, path, 2)
    expect(recent).toEqual(['c', 'a'])
  })
})

test('a renamed file keeps its tab, and the tab of the file it replaced goes', () => {
  let state = openEditorTab(EMPTY_EDITOR_TABS, file('src/a.ts'), { pin: true })
  state = openEditorTab(state, file('src/b.ts'), { pin: true })
  state = openEditorTab(state, file('src2/a.ts'), { pin: true })
  state = activateEditorTab(state, key('src/a.ts'))
  state = renameEditorTabs(state, { ownerId: 'wt-1', from: 'src/a.ts', to: 'src/b.ts' })
  expect(paths(state)).toEqual(['src/b.ts', 'src2/a.ts'])
  expect(state.activeKey).toBe(key('src/b.ts'))
  state = renameEditorTabs(state, { ownerId: 'wt-1', from: 'src', to: 'lib' })
  expect(paths(state)).toEqual(['lib/b.ts', 'src2/a.ts'])
  expect(renameEditorTabs(state, { ownerId: 'wt-2', from: 'lib', to: 'x' })).toBe(state)
})

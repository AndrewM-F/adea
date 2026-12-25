import { describe, expect, test } from 'bun:test'
import { ChangeSet } from '@codemirror/state'

import {
  EMPTY_EDITOR_PANES,
  activeEditorPaneTab,
  dropEditorPane,
  editorPaneTabs,
  focusEditorPane,
  pruneEditorPanes,
  splitEditorPane,
  targetEditorLeaf,
  unsavedOnlyIn,
  updateEditorPane,
} from '../src/editor/editor-panes'
import {
  openEditorTab,
  requiresEditorDiscard,
  setEditorTabDirty,
  type EditorTabFile,
} from '../src/editor/editor-tabs'
import { keepEditorPanes, keptEditorPanes } from '../src/editor/editor-drafts'
import { documentPeerCount, joinDocument, type DocumentPeer } from '../src/editor/editor-sync'
import { baseTextFromHunks, diffLineChanges } from '../src/editor/git-gutter'

const file = (relativePath: string): EditorTabFile => ({
  worktreeId: 'wt',
  generation: 1,
  rootIdentity: { mtimeNs: '1', size: '1' },
  relativePath,
  identity: { mtimeNs: '1', size: '1' },
})

const key = (relativePath: string) => `wt\u0000${relativePath}`

describe('editor panes', () => {
  test('each pane keeps its own tabs', () => {
    let state = updateEditorPane(EMPTY_EDITOR_PANES, 'a', (tabs) =>
      openEditorTab(tabs, file('a.ts'), { pin: true })
    )
    state = updateEditorPane(state, 'b', (tabs) => openEditorTab(tabs, file('b.ts'), { pin: true }))
    expect(editorPaneTabs(state, 'a').tabs.map((tab) => tab.key)).toEqual([key('a.ts')])
    expect(editorPaneTabs(state, 'b').tabs.map((tab) => tab.key)).toEqual([key('b.ts')])
  })

  test('a session finds its open files again after another session was on screen', () => {
    const open = updateEditorPane(EMPTY_EDITOR_PANES, 'a', (tabs) =>
      openEditorTab(tabs, file('a.ts'), { pin: true })
    )
    keepEditorPanes('session-a', open)
    keepEditorPanes('session-b', EMPTY_EDITOR_PANES)
    keepEditorPanes(undefined, open)
    expect(keptEditorPanes('session-a')).toBe(open)
    expect(keptEditorPanes('session-b')).toBe(EMPTY_EDITOR_PANES)
    expect(keptEditorPanes(undefined)).toBe(EMPTY_EDITOR_PANES)
    keepEditorPanes('session-a', EMPTY_EDITOR_PANES)
    expect(keptEditorPanes('session-a')).toBe(EMPTY_EDITOR_PANES)
  })

  test('a plain open lands in the focused editor, else the last focused, else the first', () => {
    const state = focusEditorPane(EMPTY_EDITOR_PANES, 'b')
    expect(targetEditorLeaf(state, 'a', ['a', 'b'])).toBe('a')
    expect(targetEditorLeaf(state, 'terminal', ['a', 'b'])).toBe('b')
    expect(targetEditorLeaf(EMPTY_EDITOR_PANES, 'terminal', ['a', 'b'])).toBe('a')
    expect(targetEditorLeaf(state, 'terminal', [])).toBeUndefined()
  })

  test('splitting copies the active file as a kept tab and focuses the new pane', () => {
    const state = updateEditorPane(EMPTY_EDITOR_PANES, 'a', (tabs) =>
      openEditorTab(tabs, file('a.ts'))
    )
    const split = splitEditorPane(state, 'a', 'b')
    const tabs = editorPaneTabs(split, 'b')
    expect(tabs.activeKey).toBe(key('a.ts'))
    expect(tabs.tabs[0]?.preview).toBe(false)
    expect(split.lastLeafId).toBe('b')
    expect(activeEditorPaneTab(split)?.key).toBe(key('a.ts'))
  })

  test('dirty tab and pane closing remain guarded while a split has not loaded', () => {
    let state = updateEditorPane(EMPTY_EDITOR_PANES, 'a', (tabs) =>
      setEditorTabDirty(openEditorTab(tabs, file('a.ts')), key('a.ts'), true)
    )
    state = splitEditorPane(state, 'a', 'b')
    const original = editorPaneTabs(state, 'a').tabs[0]
    expect(requiresEditorDiscard(original)).toBe(true)
    expect(unsavedOnlyIn(state, 'a')?.key).toBe(key('a.ts'))
    expect(requiresEditorDiscard(undefined)).toBe(false)
  })

  test('closing one workspace tab checks only its editor panes for unsaved work', () => {
    let state = updateEditorPane(EMPTY_EDITOR_PANES, 'hidden', (tabs) =>
      setEditorTabDirty(openEditorTab(tabs, file('hidden.ts')), key('hidden.ts'), true)
    )
    state = updateEditorPane(state, 'visible', (tabs) => openEditorTab(tabs, file('visible.ts')))
    expect(unsavedOnlyIn(state, 'visible')).toBeUndefined()
    expect(unsavedOnlyIn(state, 'hidden')?.key).toBe(key('hidden.ts'))
  })

  test('closed leaves drop their tabs and the last focused pane moves on', () => {
    let state = updateEditorPane(EMPTY_EDITOR_PANES, 'a', (tabs) =>
      openEditorTab(tabs, file('a.ts'))
    )
    state = splitEditorPane(state, 'a', 'b')
    const dropped = dropEditorPane(state, 'b')
    expect(Object.keys(dropped.panes)).toEqual(['a'])
    expect(dropped.lastLeafId).toBe('a')
    const pruned = pruneEditorPanes(state, ['b'])
    expect(Object.keys(pruned.panes)).toEqual(['b'])
  })
})

const peer = (text: string | undefined, received: ChangeSet[] = []): DocumentPeer<string> => ({
  held: () =>
    text === undefined
      ? undefined
      : {
          text,
          document: { text, eols: [], endsWithNewline: false, hadBom: false },
          savedText: text,
          identity: 'on disk',
          conflict: false,
          dirty: false,
        },
  applyChanges: (changes) => received.push(changes),
  shown: () => undefined,
  saved: () => undefined,
})

describe('editor sync', () => {
  test('a second pane starts from the loaded pane and gets its edits', () => {
    const first: ChangeSet[] = []
    const second: ChangeSet[] = []
    const a = joinDocument('file', peer('hello', first))
    const b = joinDocument('file', peer(undefined, second))
    expect(b.existing()?.text).toBe('hello')
    const change = ChangeSet.of({ from: 5, insert: '!' }, 5)
    a.changed(change)
    expect(second).toEqual([change])
    expect(first).toEqual([])
    a.leave()
    b.leave()
    expect(documentPeerCount('file')).toBe(0)
  })
})

describe('git gutter', () => {
  test('rebuilds the index text from unstaged hunks', () => {
    const disk = ['one', 'two changed', 'three', 'new', 'four'].join('\n')
    const base = baseTextFromHunks(disk, [
      {
        newStart: 1,
        newLines: 5,
        lines: [
          { kind: 'context', text: 'one' },
          { kind: 'delete', text: 'two' },
          { kind: 'add', text: 'two changed' },
          { kind: 'context', text: 'three' },
          { kind: 'add', text: 'new' },
          { kind: 'context', text: 'four' },
        ],
      },
    ])
    expect(base).toBe(['one', 'two', 'three', 'four'].join('\n'))
  })

  test('rebuilds the index text of a file with Windows line endings', () => {
    // Git prints the carriage return as part of the line; the open text never holds it.
    const lines = [
      { kind: 'context' as const, text: 'one\r' },
      { kind: 'delete' as const, text: 'two\r' },
      { kind: 'add' as const, text: 'TWO\r' },
    ]
    expect(baseTextFromHunks('one\nTWO', [{ newStart: 1, newLines: 2, lines }])).toBe('one\ntwo')
  })

  test('refuses hunks that no longer fit the text', () => {
    const hunk = {
      newStart: 1,
      newLines: 1,
      lines: [{ kind: 'add' as const, text: 'gone' }],
    }
    expect(baseTextFromHunks('other', [hunk])).toBeUndefined()
  })

  test('marks added, modified and removed lines', () => {
    const base = ['a', 'b', 'c', 'd', 'e']
    const current = ['a', 'B', 'c', 'new', 'd']
    expect(diffLineChanges(base, current)).toEqual([
      { line: 1, kind: 'modified' },
      { line: 3, kind: 'added' },
      { line: 4, kind: 'deleted' },
    ])
    expect(diffLineChanges(base, base)).toEqual([])
    expect(diffLineChanges(['a', 'b'], ['A', 'new', 'b'])).toEqual([
      { line: 0, kind: 'modified' },
      { line: 1, kind: 'added' },
    ])
    expect(diffLineChanges(['x', ...base], base)).toEqual([{ line: 0, kind: 'deleted' }])
  })
})

// Unsaved text outlives a reload of the window and a rename in the Files tree.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { EditorPanesState } from '../src/editor/editor-panes'
import { openEditorTab, setEditorTabDirty, EMPTY_EDITOR_TABS } from '../src/editor/editor-tabs'
import { editorDocumentKey } from '../src/editor/editor-sync'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

const scope = { accountId: 'account-1', workspaceId: 'workspace-1', runtimeNodeId: 'node-1' }
const identity = { mtimeNs: '1', size: '4' }
const file = (relativePath: string) => ({
  worktreeId: 'wt-1',
  generation: 1,
  rootIdentity: identity,
  relativePath,
  identity,
})
const hold = (text: string) => ({
  text,
  document: { text: 'old', eols: ['lf' as const], endsWithNewline: true, hadBom: false },
  savedText: 'old',
  identity,
  conflict: false,
  dirty: true,
})
const paneWith = (relativePath: string, dirty = true): EditorPanesState => {
  const opened = openEditorTab(EMPTY_EDITOR_TABS, file(relativePath))
  return {
    panes: { 'dev-editor-1': setEditorTabDirty(opened, opened.activeKey!, dirty) },
    lastLeafId: 'dev-editor-1',
  }
}

/** The module as a window that just loaded has it. */
let windows = 0
const load = async (): Promise<typeof import('../src/editor/editor-drafts')> =>
  import(`../src/editor/editor-drafts?window=${(windows += 1)}`)

const cleanups: (() => void)[] = []
beforeEach(() => localStorage.clear())
afterEach(() => cleanups.splice(0).forEach((run) => run()))

test('text not saved comes back after a reload, with its tab', async () => {
  const panes = paneWith('src/a.ts')
  const before = await load()
  cleanups.push(before.restoreUnsavedText(() => ({ sessionId: 'session-1', panes })))
  const key = before.editorDraftKey('session-1', editorDocumentKey(scope, file('src/a.ts')))
  cleanups.push(before.trackOpenEditor({ draftKey: key, held: () => hold('mine') }))
  window.dispatchEvent(new Event('pagehide'))

  const after = await load()
  cleanups.push(after.restoreUnsavedText(() => ({ sessionId: undefined, panes })))
  expect(after.keptEditorPanes('session-1')).toEqual(panes)
  expect(after.editorDraft(key)).toEqual(hold('mine'))
})

test('nothing is stored for a tab without edits, or one that was closed', async () => {
  const drafts = await load()
  let panes = paneWith('src/a.ts')
  cleanups.push(drafts.restoreUnsavedText(() => ({ sessionId: 'session-1', panes })))
  const key = drafts.editorDraftKey('session-1', editorDocumentKey(scope, file('src/a.ts')))
  drafts.keepEditorDraft(key, hold('mine'))
  drafts.storeUnsavedText()
  expect(localStorage.length).toBe(1)
  panes = paneWith('src/a.ts', false)
  drafts.storeUnsavedText()
  expect(localStorage.length).toBe(0)
})

test('renaming a folder takes the kept text and tabs of the files in it along', async () => {
  const drafts = await load()
  const oldKey = drafts.editorDraftKey('session-2', editorDocumentKey(scope, file('src/a.ts')))
  const newKey = drafts.editorDraftKey('session-2', editorDocumentKey(scope, file('lib/a.ts')))
  drafts.keepEditorDraft(oldKey, hold('mine'))
  drafts.keepEditorPanes('session-2', paneWith('src/a.ts'))
  drafts.renameEditorDrafts(
    { ownerId: 'wt-1', from: 'src', to: 'lib' },
    { sessionId: 'session-1', documentKeys: [] }
  )
  expect(drafts.editorDraft(oldKey)).toBeUndefined()
  expect(drafts.editorDraft(newKey)).toEqual(hold('mine'))
  const [tab] = drafts.keptEditorPanes('session-2').panes['dev-editor-1']!.tabs
  expect(tab?.file.relativePath).toBe('lib/a.ts')
  // Another checkout's file of the same name is not touched.
  drafts.renameEditorDrafts(
    { ownerId: 'wt-2', from: 'lib', to: 'other' },
    { sessionId: 'session-1', documentKeys: [] }
  )
  expect(drafts.editorDraft(newKey)).toEqual(hold('mine'))
})

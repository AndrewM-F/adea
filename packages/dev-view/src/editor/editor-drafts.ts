/*
 * What the editor keeps while its session is off screen (dev view). Another session's layout
 * replaces the panes, and leaving the Dev view unmounts them, so the open tabs and the text not
 * saved yet wait here, in this window's memory, until the person comes back. A reload or a restart
 * (an update) empties that memory, so unsaved text is also written to the window's storage and read
 * back from it once.
 */
import type { FileIdentity } from '@adea-ai/types/dev-runtime'

import { EMPTY_EDITOR_PANES, renameEditorPanes, type EditorPanesState } from './editor-panes'
import { heldDocument, type DocumentHold } from './editor-sync'
import { renamedPath, type EditorFileRename } from './editor-tabs'

/** Text not saved when its editor closed, with the file it was typed on. */
type EditorDraft = DocumentHold<FileIdentity>

const STORAGE_KEY = 'adea.dev.editor-unsaved.v1'
/** Storage holds a few megabytes for the whole app. */
const STORAGE_MAX = 2 * 1024 * 1024
const STORE_DELAY_MS = 1_000

const drafts = new Map<string, EditorDraft>()
const panesBySession = new Map<string, EditorPanesState>()

/** `key` names the session and the file: two sessions in one checkout keep their own edits. */
export function editorDraftKey(sessionId: string | undefined, documentKey: string): string {
  return `${sessionId ?? ''}\u0000${documentKey}`
}

export function keepEditorDraft(key: string, draft: EditorDraft): void {
  drafts.set(key, draft)
  storeSoon()
}

/** The kept text. It stays kept until an editor shows it and drops it here. */
export function editorDraft(key: string): EditorDraft | undefined {
  return drafts.get(key)
}

export function dropEditorDraft(key: string): void {
  drafts.delete(key)
  storeSoon()
}

/** Keeps a session's open files as its panes leave the screen. */
export function keepEditorPanes(sessionId: string | undefined, panes: EditorPanesState): void {
  if (!sessionId) return
  if (Object.keys(panes.panes).length === 0) panesBySession.delete(sessionId)
  else panesBySession.set(sessionId, panes)
}

/** The files a session had open when it last left the screen. */
export function keptEditorPanes(sessionId: string | undefined): EditorPanesState {
  return (sessionId && panesBySession.get(sessionId)) || EMPTY_EDITOR_PANES
}

/**
 * Unsaved text follows a rename to the new name: that of every open editor, whose tab is about to
 * open again under it, and that kept for sessions off screen. Their tabs follow too.
 */
export function renameEditorDrafts(
  rename: EditorFileRename,
  shown: Readonly<{ sessionId: string | undefined; documentKeys: readonly string[] }>
): void {
  for (const documentKey of shown.documentKeys) {
    const moved = renamedDocumentKey(documentKey, rename)
    const hold = heldDocument(documentKey) as EditorDraft | undefined
    if (moved && hold?.dirty) drafts.set(editorDraftKey(shown.sessionId, moved), hold)
  }
  for (const [key, draft] of Array.from(drafts)) {
    const moved = renamedDocumentKey(key, rename)
    if (!moved) continue
    drafts.delete(key)
    if (!drafts.has(moved)) drafts.set(moved, draft)
  }
  for (const [sessionId, panes] of panesBySession)
    panesBySession.set(sessionId, renameEditorPanes(panes, rename))
  storeSoon()
}

/** A document or draft key ends in its owner and its path. */
function renamedDocumentKey(key: string, rename: EditorFileRename): string | undefined {
  const parts = key.split('\u0000')
  const path = parts.pop() ?? ''
  if (parts[parts.length - 1] !== rename.ownerId) return undefined
  const moved = renamedPath(path, rename.from, rename.to)
  return moved === undefined ? undefined : [...parts, moved].join('\u0000')
}

// ── Unsaved text past a reload ──────────────────────────────────────────────

type OpenEditor = Readonly<{ draftKey: string; held(): EditorDraft | undefined }>
const openEditors = new Set<OpenEditor>()
let shownPanes:
  | (() => Readonly<{ sessionId: string | undefined; panes: EditorPanesState }>)
  | undefined
let storeTimer: ReturnType<typeof setTimeout> | undefined
/** Another window may have written the entry: only what this window wrote or read is removed. */
let stored = false

/** An open editor, whose unsaved text is stored too. Returns what forgets it. */
export function trackOpenEditor(editor: OpenEditor): () => void {
  openEditors.add(editor)
  return () => void openEditors.delete(editor)
}

function windowStorage(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** Stores the unsaved text a moment from now: a burst of typing is written once. */
export function storeSoon(): void {
  if (typeof window === 'undefined' || !shownPanes) return
  storeTimer ??= setTimeout(storeUnsavedText, STORE_DELAY_MS)
}

export function storeUnsavedText(): void {
  clearTimeout(storeTimer)
  storeTimer = undefined
  const storage = windowStorage()
  if (!storage) return
  const unsaved = new Map(drafts)
  for (const editor of openEditors) {
    const hold = editor.held()
    if (hold?.dirty) unsaved.set(editor.draftKey, hold)
  }
  const shown = shownPanes?.()
  const panes = new Map(panesBySession)
  if (shown?.sessionId) panes.set(shown.sessionId, shown.panes)
  // Text whose tab the person closed was given up: it is no longer unsaved work.
  const sessions = new Set<string>()
  for (const key of Array.from(unsaved.keys())) {
    const sessionId = key.slice(0, key.indexOf('\u0000'))
    const open = Object.values(panes.get(sessionId)?.panes ?? {}).some((pane) =>
      pane.tabs.some((tab) => tab.dirty && key.endsWith(`\u0000${tab.key}`))
    )
    if (open) sessions.add(sessionId)
    else unsaved.delete(key)
  }
  try {
    if (unsaved.size === 0) {
      if (stored) storage.removeItem(STORAGE_KEY)
      stored = false
      return
    }
    const text = JSON.stringify({
      drafts: [...unsaved],
      panes: [...panes].filter(([sessionId]) => sessions.has(sessionId)),
    })
    // Past the budget the last text that fitted stays: some of the work is better than none.
    if (text.length > STORAGE_MAX) return
    storage.setItem(STORAGE_KEY, text)
    stored = true
  } catch {
    // Storage is full or off: the text stays in this window's memory only.
  }
}

/** Reads back the text a reload left behind, once, and starts storing this window's. */
export function restoreUnsavedText(shown: NonNullable<typeof shownPanes>): () => void {
  shownPanes = shown
  if (!stored) {
    try {
      const saved = JSON.parse(windowStorage()?.getItem(STORAGE_KEY) ?? 'null') as {
        drafts: [string, EditorDraft][]
        panes: [string, EditorPanesState][]
      } | null
      if (saved) {
        for (const [key, draft] of saved.drafts)
          if (typeof draft.text === 'string' && !drafts.has(key)) drafts.set(key, draft)
        for (const [sessionId, panes] of saved.panes)
          if (!panesBySession.has(sessionId)) panesBySession.set(sessionId, panes)
        stored = true
      }
    } catch {
      // An entry that cannot be read holds nothing to restore.
    }
  }
  window.addEventListener('pagehide', storeUnsavedText)
  window.addEventListener('beforeunload', storeUnsavedText)
  return () => {
    window.removeEventListener('pagehide', storeUnsavedText)
    window.removeEventListener('beforeunload', storeUnsavedText)
  }
}

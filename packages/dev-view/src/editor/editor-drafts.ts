/*
 * What the editor keeps while its session is off screen (dev view). Another session's layout
 * replaces the panes, and leaving the Dev view unmounts them, so the open tabs and the text not
 * saved yet wait here, in this window's memory, until the person comes back.
 */
import type { FileIdentity } from '@adea-ai/types/dev-runtime'

import { EMPTY_EDITOR_PANES, type EditorPanesState } from './editor-panes'
import type { DocumentHold } from './editor-sync'

/** Text not saved when its editor closed, with the file it was typed on. */
type EditorDraft = DocumentHold<FileIdentity>

const drafts = new Map<string, EditorDraft>()

/** `key` names the session and the file: two sessions in one checkout keep their own edits. */
export function keepEditorDraft(key: string, draft: EditorDraft): void {
  drafts.set(key, draft)
}

/** The kept text. It stays kept until an editor shows it and drops it here. */
export function editorDraft(key: string): EditorDraft | undefined {
  return drafts.get(key)
}

export function dropEditorDraft(key: string): void {
  drafts.delete(key)
}

const panesBySession = new Map<string, EditorPanesState>()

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

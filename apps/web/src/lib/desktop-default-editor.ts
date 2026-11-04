// The code editor a worktree opens in, shared by Settings (which sets it) and the Dev sidebar
// (which offers "Open in <editor>"). The shell holds the choice; this keeps the latest answer in a
// signal so a change in Settings reaches the sidebar without a reload.
import type { DefaultEditorService, DefaultEditorState } from '@adea-ai/workspace-ui/platform'
import { createSignal } from 'solid-js'

import { invoke } from './desktop-bridge'

export type DefaultEditorChoice = Readonly<{ id: string; label: string }>

const [state, setState] = createSignal<DefaultEditorState | undefined>()

/** The chosen editor while it is installed; undefined when none is chosen or it is not known yet. */
export function defaultEditorChoice(): DefaultEditorChoice | undefined {
  const current = state()
  return current?.installed.find((editor) => editor.id === current.selected)
}

const remember = (next: DefaultEditorState): DefaultEditorState => {
  setState(next)
  return next
}

export const desktopDefaultEditorService: DefaultEditorService = Object.freeze({
  get: async () => remember(await invoke<DefaultEditorState>('default_editor_get')),
  set: async (id: string | null) =>
    remember(await invoke<DefaultEditorState>('default_editor_set', { id })),
})

// How the Files editor behaves and looks, as device preferences kept in `localStorage`: whether
// long lines wrap, whether the gutter shows line numbers, whether the caret's line is highlighted,
// and when an edited file saves itself. The editor reads them when it opens and follows a change
// live, so flipping a switch in Appearance or Settings takes effect in an open file.
//
// The preferences reach the page from more than one bundle (the editor chunk and the Settings
// panel), so the state is one shared copy under a global symbol.

import { createDevicePreference } from '@adea-ai/state/persisted-storage'

/** Never saves on its own, after a pause in typing, or when the editor loses focus. */
export type EditorAutosave = 'off' | 'delay' | 'blur'

export type EditorPreferences = Readonly<{
  wordWrap: boolean
  autosave: EditorAutosave
  /** Line numbers in the gutter. On unless turned off. */
  lineNumbers: boolean
  /** A tint on the line the caret is on. On unless turned off. */
  highlightActiveLine: boolean
}>

export const EDITOR_PREFERENCES_KEY = 'adea:files-editor:v1'

/** The pause after the last keystroke before `delay` autosave writes the file. */
export const AUTOSAVE_DELAY_MS = 1000

export const DEFAULT_EDITOR_PREFERENCES: EditorPreferences = {
  wordWrap: false,
  autosave: 'off',
  lineNumbers: true,
  highlightActiveLine: true,
}

/** Reads a saved value, keeping what is valid and defaulting the rest. */
export function parseEditorPreferences(raw: string | null | undefined): EditorPreferences {
  if (!raw) return DEFAULT_EDITOR_PREFERENCES
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof EditorPreferences, unknown>> | null
    const autosave = parsed?.autosave
    return {
      wordWrap: parsed?.wordWrap === true,
      autosave: autosave === 'delay' || autosave === 'blur' ? autosave : 'off',
      lineNumbers: parsed?.lineNumbers !== false,
      highlightActiveLine: parsed?.highlightActiveLine !== false,
    }
  } catch {
    return DEFAULT_EDITOR_PREFERENCES
  }
}

const preference = createDevicePreference<EditorPreferences>({
  key: EDITOR_PREFERENCES_KEY,
  shared: Symbol.for('adea.dev-view.editor-preferences'),
  parse: parseEditorPreferences,
  serialize: (value) => {
    const isDefault =
      !value.wordWrap && value.autosave === 'off' && value.lineNumbers && value.highlightActiveLine
    if (isDefault) return undefined
    // The two newer switches are stored only when off, so a record that never touched them
    // keeps the bytes it always had.
    return JSON.stringify({
      wordWrap: value.wordWrap,
      autosave: value.autosave,
      ...(value.lineNumbers ? {} : { lineNumbers: false }),
      ...(value.highlightActiveLine ? {} : { highlightActiveLine: false }),
    })
  },
})

export const editorPreferences = preference.get
export const subscribeEditorPreferences = preference.subscribe

export function setEditorPreferences(patch: Partial<EditorPreferences>): void {
  preference.set({ ...editorPreferences(), ...patch })
}

// How the Files editor behaves, as two device preferences kept in `localStorage`: whether long
// lines wrap, and when an edited file saves itself. The editor reads them when it opens and
// follows a change live, so flipping a switch in Settings takes effect in an open file.
//
// The preferences reach the page from more than one bundle (the editor chunk and the Settings
// panel), so the state is one shared copy under a global symbol.

/** Never saves on its own, after a pause in typing, or when the editor loses focus. */
export type EditorAutosave = 'off' | 'delay' | 'blur'

export type EditorPreferences = Readonly<{ wordWrap: boolean; autosave: EditorAutosave }>

export const EDITOR_PREFERENCES_KEY = 'adea:files-editor:v1'

/** The pause after the last keystroke before `delay` autosave writes the file. */
export const AUTOSAVE_DELAY_MS = 1000

export const DEFAULT_EDITOR_PREFERENCES: EditorPreferences = { wordWrap: false, autosave: 'off' }

type State = { value: EditorPreferences | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.dev-view.editor-preferences')
const state: State = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  value: undefined,
  listeners: new Set<() => void>(),
}) as State

function storage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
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
    }
  } catch {
    return DEFAULT_EDITOR_PREFERENCES
  }
}

export function editorPreferences(): EditorPreferences {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(EDITOR_PREFERENCES_KEY) ?? null
    } catch {
      // Unreadable storage means the defaults.
    }
    state.value = parseEditorPreferences(saved)
  }
  return state.value
}

export function setEditorPreferences(patch: Partial<EditorPreferences>): void {
  const next = { ...editorPreferences(), ...patch }
  state.value = next
  try {
    if (next.wordWrap === DEFAULT_EDITOR_PREFERENCES.wordWrap && next.autosave === 'off')
      storage()?.removeItem(EDITOR_PREFERENCES_KEY)
    else storage()?.setItem(EDITOR_PREFERENCES_KEY, JSON.stringify(next))
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Calls `listener` after a preference changes; returns the way to stop. */
export function subscribeEditorPreferences(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}

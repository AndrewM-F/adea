// How the Files editor behaves and looks, as device preferences kept in `localStorage`: whether
// long lines wrap, whether the gutter shows line numbers, whether the caret's line is highlighted,
// and when an edited file saves itself. The editor reads them when it opens and follows a change
// live, so flipping a switch in Appearance or Settings takes effect in an open file.
//
// The preferences reach the page from more than one bundle (the editor chunk and the Settings
// panel), so the state is one shared copy under a global symbol.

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
      lineNumbers: parsed?.lineNumbers !== false,
      highlightActiveLine: parsed?.highlightActiveLine !== false,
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
    // The two newer switches are stored only when off, so a record that never touched them
    // keeps the bytes it always had.
    const saved = {
      wordWrap: next.wordWrap,
      autosave: next.autosave,
      ...(next.lineNumbers ? {} : { lineNumbers: false }),
      ...(next.highlightActiveLine ? {} : { highlightActiveLine: false }),
    }
    const isDefault =
      !next.wordWrap && next.autosave === 'off' && next.lineNumbers && next.highlightActiveLine
    if (isDefault) storage()?.removeItem(EDITOR_PREFERENCES_KEY)
    else storage()?.setItem(EDITOR_PREFERENCES_KEY, JSON.stringify(saved))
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

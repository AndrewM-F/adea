// How the Files pane lists a folder, as a device preference kept in `localStorage`: whether dotfiles
// and what Git ignores are shown. They are shown unless the person turns that off, so a device that
// never chose behaves as it always has. The pane reads the choice when it lists and reloads the tree
// when it changes, so flipping the switch in Settings takes effect in an open pane.
//
// The choice reaches the page from more than one bundle (the pane and the Settings panel), so the
// state is one shared copy under a global symbol.

export type FilesPreferences = Readonly<{ showHidden: boolean }>

export const FILES_PREFERENCES_KEY = 'adea:files-view:v1'

export const DEFAULT_FILES_PREFERENCES: FilesPreferences = { showHidden: true }

type State = { value: FilesPreferences | undefined; listeners: Set<() => void> }
const STATE_KEY = Symbol.for('adea.dev-view.files-preferences')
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

/** Reads a saved value; only an explicit `false` hides, anything else keeps the default. */
export function parseFilesPreferences(raw: string | null | undefined): FilesPreferences {
  if (!raw) return DEFAULT_FILES_PREFERENCES
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof FilesPreferences, unknown>> | null
    return { showHidden: parsed?.showHidden !== false }
  } catch {
    return DEFAULT_FILES_PREFERENCES
  }
}

export function filesPreferences(): FilesPreferences {
  if (state.value === undefined) {
    let saved: string | null = null
    try {
      saved = storage()?.getItem(FILES_PREFERENCES_KEY) ?? null
    } catch {
      // Unreadable storage means the defaults.
    }
    state.value = parseFilesPreferences(saved)
  }
  return state.value
}

export function setFilesPreferences(patch: Partial<FilesPreferences>): void {
  const next = { ...filesPreferences(), ...patch }
  state.value = next
  try {
    // The default is the absence of a choice, so a person who goes back to it keeps nothing.
    if (next.showHidden === DEFAULT_FILES_PREFERENCES.showHidden)
      storage()?.removeItem(FILES_PREFERENCES_KEY)
    else storage()?.setItem(FILES_PREFERENCES_KEY, JSON.stringify(next))
  } catch {
    // The choice still applies for this session.
  }
  for (const listener of state.listeners) listener()
}

/** Calls `listener` after a preference changes; returns the way to stop. */
export function subscribeFilesPreferences(listener: () => void): () => void {
  state.listeners.add(listener)
  return () => state.listeners.delete(listener)
}

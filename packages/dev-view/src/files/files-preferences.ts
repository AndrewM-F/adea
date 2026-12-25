// How the Files pane lists a folder, as a device preference kept in `localStorage`: whether dotfiles
// and what Git ignores are shown. They are shown unless the person turns that off, so a device that
// never chose behaves as it always has. The pane reads the choice when it lists and reloads the tree
// when it changes, so flipping the switch in Settings takes effect in an open pane.
//
// The choice reaches the page from more than one bundle (the pane and the Settings panel), so the
// state is one shared copy under a global symbol.

import { createDevicePreference } from '@adea-ai/state/persisted-storage'

export type FilesPreferences = Readonly<{ showHidden: boolean }>

export const FILES_PREFERENCES_KEY = 'adea:files-view:v1'

export const DEFAULT_FILES_PREFERENCES: FilesPreferences = { showHidden: true }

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

const preference = createDevicePreference<FilesPreferences>({
  key: FILES_PREFERENCES_KEY,
  shared: Symbol.for('adea.dev-view.files-preferences'),
  parse: parseFilesPreferences,
  serialize: (value) =>
    // The default is the absence of a choice, so a person who goes back to it keeps nothing.
    value.showHidden === DEFAULT_FILES_PREFERENCES.showHidden ? undefined : JSON.stringify(value),
})

export const filesPreferences = preference.get
export const subscribeFilesPreferences = preference.subscribe

export function setFilesPreferences(patch: Partial<FilesPreferences>): void {
  preference.set({ ...filesPreferences(), ...patch })
}

// Appearance › Follow system theme: applies the desktop's theme while the switch is on. Rendered
// once by the desktop entry, inside the ThemeProvider; it renders nothing.
import { useTheme } from '@adea-ai/app-framework/appearance-host'
import { defaultPreferenceStorage } from '@adea-ai/ui/lib/preference-store'
import {
  SYSTEM_THEME_IMPORT_ID,
  catalogueThemeForSystem,
  followSystemTheme,
  systemTheme,
  systemThemeDocument,
  type SystemThemeSnapshot,
} from '@adea-ai/workspace-ui/system-theme'
import { createEffect, onCleanup } from 'solid-js'
import { watchDesktopSystemTheme } from '../lib/desktop-system-theme'

/** The theme id to select for a report: the catalogue's, or the mirrored import of its palette. */
async function themeIdFor(theme: SystemThemeSnapshot): Promise<string | undefined> {
  if (theme.source !== 'omarchy' || !theme.name || !theme.appearance) return undefined
  const catalogue = catalogueThemeForSystem(theme.name, theme.appearance)
  if (catalogue || !theme.palette) return catalogue
  const { importCustomThemeAtomically } = await import('@adea-ai/app-framework/custom-theme-import')
  const result = await importCustomThemeAtomically(
    systemThemeDocument(theme.name, theme.appearance, theme.palette),
    defaultPreferenceStorage(),
    { replaceId: SYSTEM_THEME_IMPORT_ID }
  )
  return result.ok ? result.theme.id : undefined
}

export function SystemThemeSync() {
  const appearance = useTheme()
  onCleanup(watchDesktopSystemTheme())
  // An import is asynchronous: a newer report or the switch turning off drops the older result.
  let generation = 0
  // The last report applied, so a repeated report (the same theme published again) changes nothing.
  let applied: string | undefined
  createEffect(
    () => (followSystemTheme() ? systemTheme() : undefined),
    (theme) => {
      const mine = ++generation
      if (!theme) {
        applied = undefined
        return
      }
      const key = JSON.stringify(theme)
      if (key === applied || !theme.appearance) return
      const mode = theme.appearance
      void themeIdFor(theme)
        .catch(() => undefined)
        .then((id) => {
          if (mine !== generation) return
          applied = key
          const selection = appearance.selection()
          const slot = mode === 'light' ? 'lightThemeId' : 'darkThemeId'
          const patch = {
            ...(selection.appearance === mode ? {} : { mode }),
            ...(id === undefined || selection[slot] === id ? {} : { [slot]: id }),
          }
          if (Object.keys(patch).length > 0) appearance.update(patch)
        })
    }
  )
  return null
}

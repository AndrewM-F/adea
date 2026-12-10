// Follows the desktop's theme while the user has not picked a mode or a theme: applies each report
// the shell sends, and stops when the user picks a mode or a theme (picking System follows again).
// Rendered once by the desktop entry, inside the ThemeProvider; it renders nothing.
import { useTheme } from '@adea-ai/app-framework/appearance-host'
import { defaultPreferenceStorage } from '@adea-ai/ui/lib/preference-store'
import {
  SYSTEM_THEME_IMPORT_ID,
  catalogueThemeForSystem,
  followAfterSelectionChange,
  followSystemTheme,
  loadThemeLookup,
  setFollowSystemTheme,
  systemTheme,
  systemThemeDocument,
  type FollowedSelection,
  type SystemThemeSnapshot,
} from '@adea-ai/workspace-ui/system-theme'
import { createEffect, onCleanup } from 'solid-js'
import { watchDesktopSystemTheme } from '../lib/desktop-system-theme'
import { watchTerminalAppearance } from '../lib/desktop-terminal-appearance'

/** The theme id to select for a report: the catalogue's, or the mirrored import of its palette. */
async function themeIdFor(theme: SystemThemeSnapshot): Promise<string | undefined> {
  if (theme.source !== 'omarchy' || !theme.name || !theme.appearance) return undefined
  const catalogue = catalogueThemeForSystem(theme.name, theme.appearance, await loadThemeLookup())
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
  // New terminals start knowing whether they are dark or light (COLORFGBG).
  onCleanup(watchTerminalAppearance())
  // An import is asynchronous: a newer report or following stopping drops the older result.
  let generation = 0
  // The last report applied, so a repeated report (the same theme published again) changes nothing.
  let applied: string | undefined
  // The selection as following last left it; any other selection is the user's pick.
  const followed = (): FollowedSelection => {
    const { appearance: mode, lightThemeId, darkThemeId } = appearance.selection()
    return { appearance: mode, lightThemeId, darkThemeId }
  }
  let ours = followed()
  createEffect(followed, (current) => {
    const follow = followAfterSelectionChange(current, ours)
    ours = current
    if (follow === undefined || follow === followSystemTheme()) return
    applied = undefined
    setFollowSystemTheme(follow)
  })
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
          const patch: { mode?: typeof mode; lightThemeId?: string; darkThemeId?: string } = {
            ...(selection.appearance === mode ? {} : { mode }),
            ...(id === undefined || selection[slot] === id ? {} : { [slot]: id }),
          }
          if (Object.keys(patch).length === 0) return
          ours = {
            appearance: patch.mode ?? ours.appearance,
            lightThemeId: patch.lightThemeId ?? ours.lightThemeId,
            darkThemeId: patch.darkThemeId ?? ours.darkThemeId,
          }
          appearance.update(patch)
        })
    }
  )
  return null
}

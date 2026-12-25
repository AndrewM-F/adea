// A theme, font or accent picked in one window reaches the other open windows. Each window reads the
// appearance document once, at start, and writes its whole copy on a change, so without this a pop-out
// kept the old theme and its next change put it back everywhere. Rendered once, inside the
// ThemeProvider; it renders nothing.
import { useTheme } from '@adea-ai/app-framework/appearance-host'
import {
  APPEARANCE_STORAGE_KEY,
  normalizeAppearancePreferences,
} from '@adea-ai/app-framework/appearance-preferences'
import { browserStorage } from '@adea-ai/state/persisted-storage'
import { reloadFollowSystemTheme } from '@adea-ai/workspace-ui/system-theme'
import { onCleanup } from 'solid-js'
import { adoptSelection } from '../lib/adopted-appearance'

/** Taking a document over writes it again, so wait for a run of changes (zoom steps) to end. */
const QUIET_MS = 150

export function AppearanceWindowSync() {
  const appearance = useTheme()
  let timer: ReturnType<typeof setTimeout> | undefined
  const adopt = () => {
    let stored: unknown
    try {
      stored = JSON.parse(browserStorage()?.getItem(APPEARANCE_STORAGE_KEY) ?? 'null')
    } catch {
      return
    }
    const { value, retainedRaw } = normalizeAppearancePreferences(stored)
    // Nothing stored, or a document this build cannot read: keep what is on screen.
    if (retainedRaw !== undefined || stored === null) return
    adoptSelection({
      appearance: value.mode,
      lightThemeId: value.lightThemeId,
      darkThemeId: value.darkThemeId,
    })
    reloadFollowSystemTheme()
    appearance.update(value)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== APPEARANCE_STORAGE_KEY) return
    clearTimeout(timer)
    timer = setTimeout(adopt, QUIET_MS)
  }
  window.addEventListener('storage', onStorage)
  onCleanup(() => {
    clearTimeout(timer)
    window.removeEventListener('storage', onStorage)
  })
  return null
}

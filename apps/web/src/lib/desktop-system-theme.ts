// The desktop's theme over the shell bridge, followed while no mode or theme is picked: one
// snapshot at start, then every `system-theme-changed` the shell publishes. A shell that predates
// the command answers with an error, which reads as no system theme.
import { reportSystemTheme } from '@adea-ai/workspace-ui/system-theme'
import { invoke, listen } from './desktop-bridge'

const SYSTEM_THEME_CHANGED_EVENT = 'system-theme-changed'

/** Starts reporting the shell's system theme; the returned function stops it. */
export function watchDesktopSystemTheme(): () => void {
  let disposed = false
  // A change heard first is newer than the snapshot still on its way.
  let heard = false
  let unlisten: (() => void) | undefined
  void Promise.resolve()
    .then(() =>
      listen<unknown>(SYSTEM_THEME_CHANGED_EVENT, (event) => {
        heard = true
        reportSystemTheme(event?.payload)
      })
    )
    .then((dispose) => {
      if (disposed) return dispose()
      unlisten = dispose
    })
    .catch(() => undefined)
  void Promise.resolve()
    .then(() => invoke<unknown>('system_theme_snapshot'))
    .then((snapshot) => {
      if (!disposed && !heard) reportSystemTheme(snapshot)
    })
    .catch(() => undefined)
  return () => {
    disposed = true
    unlisten?.()
  }
}

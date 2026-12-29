import { plugins } from './bridge'
import { nativeShell } from './shell'

/**
 * How much works and waits, on the phone's home screen and lock screen (adea#498). The app reads the
 * two counts from the server itself, with this page's sign-in, so it can do the same while Octy is
 * closed. This client only says when to look again, and when nobody is signed in.
 */
export type GlancePlugin = {
  /** Reads the counts now. From here on the app may read them by itself. */
  refresh(): Promise<void>
  /** Takes the counts off every surface, and stops the app from reading them. */
  clear(): Promise<void>
  /** Whether work in progress also shows as a notification that stays. */
  setProgress(options: { enabled: boolean }): Promise<void>
}

/** The first app that carries the plugin. */
const GLANCE_BRIDGE = 2

export function glanceSupported(userAgent?: string): boolean {
  const shell = nativeShell(userAgent)
  return shell?.supported === true && shell.bridge >= GLANCE_BRIDGE
}

/** These surfaces are a convenience: the page works the same when the app cannot draw them. */
async function call(use: (glance: GlancePlugin) => Promise<void>): Promise<void> {
  if (!glanceSupported()) return
  await plugins()
    .then(({ glance }) => use(glance))
    .catch((error: unknown) => console.warn('[octy] The home screen was not updated', error))
}

export const refreshGlance = () => call((glance) => glance.refresh())
export const clearGlance = () => call((glance) => glance.clear())
export const setGlanceProgress = (enabled: boolean) =>
  call((glance) => glance.setProgress({ enabled }))

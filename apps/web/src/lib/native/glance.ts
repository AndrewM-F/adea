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

/**
 * Work in progress on a phone Octy sends no notifications to: the server knows no such device, so
 * the choice is kept here. Signing out removes it with the other `octy:` keys.
 */
const PROGRESS_KEY = 'octy:progress-here'

/** Android asks before any notification, this one too; a Live Activity needs no permission. */
async function mayShowProgress(ask: boolean): Promise<boolean> {
  if (!/\bAndroid\b/.test(navigator.userAgent)) return true
  const { push } = await plugins()
  const { receive } = await push.checkPermissions()
  if (!ask || !receive.startsWith('prompt')) return receive === 'granted'
  return (await push.requestPermissions()).receive === 'granted'
}

/** Whether work in progress shows here by this phone's own choice. */
export async function progressHere(): Promise<boolean> {
  return (
    glanceSupported() &&
    localStorage.getItem(PROGRESS_KEY) !== null &&
    (await mayShowProgress(false).catch(() => false))
  )
}

/** Turns it on or off here; false when the phone does not let Octy show it. Call it from a tap. */
export async function setProgressHere(enabled: boolean): Promise<boolean> {
  if (enabled && !(await mayShowProgress(true))) return false
  const { glance } = await plugins()
  await glance.setProgress({ enabled })
  if (!enabled) {
    localStorage.removeItem(PROGRESS_KEY)
    return true
  }
  localStorage.setItem(PROGRESS_KEY, 'on')
  await glance.refresh()
  return true
}

/** The server holds the choice from now on, with the device's other ones. */
export const handOverProgress = () => localStorage.removeItem(PROGRESS_KEY)

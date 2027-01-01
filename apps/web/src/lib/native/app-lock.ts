import { plugins } from './bridge'
import { nativeShell } from './shell'

/**
 * The Android app's own lock: a fingerprint, a face or the phone's screen lock before Octy shows
 * (adea#498). The app keeps the setting and asks the person itself, so this page can only ask for a
 * change.
 */
export type AppLockState = Readonly<{
  /** The phone has a screen lock to ask for. */
  available: boolean
  enabled: boolean
}>

export type AppLockPlugin = {
  getState(): Promise<AppLockState>
  /** Asks the person first. Answers with the setting as it is now, changed or not. */
  setEnabled(options: { enabled: boolean }): Promise<AppLockState>
}

/** The first app that carries the plugin. */
const APP_LOCK_BRIDGE = 3

/** Android only: the iPhone app shares the bridge version and has no lock. */
export function appLockSupported(userAgent = globalThis.navigator?.userAgent ?? ''): boolean {
  const shell = nativeShell(userAgent)
  return (
    shell?.supported === true && shell.bridge >= APP_LOCK_BRIDGE && userAgent.includes('Android')
  )
}

export const readAppLock = () => plugins().then(({ appLock }) => appLock.getState())
export const setAppLock = (enabled: boolean) =>
  plugins().then(({ appLock }) => appLock.setEnabled({ enabled }))

export function appLockDetail(state: AppLockState): string {
  return state.available
    ? 'Open Octy with your fingerprint, face or PIN'
    : 'Set a screen lock on this phone first'
}

// Desktop update surface for the browser app. On desktop the page is served by
// the Adea shell, which injects `window.__adeaDesktop` before the client boots
// (see apps/desktop/shell/src/bun/index.ts). The shell's command surface
// serves the framework update system (the framework desktop updater wired in apps/desktop/shell/src/bun/index.ts):
// signed channel descriptors, verified download and a staged swap. The framework's
// `desktopUpdateAdapter` checks every answer at this boundary and installs only a
// version the updater still offers.
import {
  type DesktopServiceInvoke,
  type DesktopUpdateStatus,
  desktopUpdateAdapter,
  type UpdateAdapter,
} from '@adea-ai/app-framework/update-adapter'
import { invoke, isDesktopRuntime } from './desktop-bridge'
import { withSyntheticDownloadProgress } from './desktop-update-progress'

export type DesktopUpdate = DesktopUpdateStatus

export function getDesktopUpdateStatus(): Promise<DesktopUpdate> {
  return invoke<DesktopUpdate>('desktop_update_status')
}

/**
 * The shell's update services, with believable download movement while an install
 * runs (`withSyntheticDownloadProgress`); every other service goes straight through.
 */
function invokeWithDownloadProgress(): DesktopServiceInvoke {
  const updater = withSyntheticDownloadProgress({
    check: () => invoke<DesktopUpdate>('desktop_update_check'),
    getStatus: getDesktopUpdateStatus,
    install: (expectedVersion) =>
      invoke<DesktopUpdate>('desktop_update_install', {
        expectedVersion,
        approved: true,
        restart: true,
      }),
  })
  return (command, args) => {
    if (command === 'desktop_update_status') return updater.getStatus()
    if (command === 'desktop_update_check') return updater.check()
    if (command === 'desktop_update_install') return updater.install(String(args?.expectedVersion))
    // A status names the installed changelog by digest; the adapter then asks for its text.
    if (command === 'desktop_update_changelog') return invoke<string>('desktop_update_changelog')
    return invoke(command, args)
  }
}

/**
 * The version dialog's adapter. Per-release notes stay hidden, and the dialog polls
 * status during a native install so it sees progress between start and end. The shell
 * serves no `desktop_update_cancel`, so the dialog offers no cancel.
 */
export function createDesktopUpdateAdapter(): UpdateAdapter {
  const invokeUpdate = invokeWithDownloadProgress()
  // The shell marks a version it will not install (update-pi-runtime-guard.ts). The framework's
  // status check keeps only the fields it knows, so the mark is read here and put back.
  let held = false
  const { cancel: _unserved, ...adapter } = desktopUpdateAdapter(
    async (command, args) => {
      const answer = await invokeUpdate(command, args)
      if (command !== 'desktop_update_changelog')
        held = (answer as { held?: unknown } | null)?.held === true
      return answer
    },
    { isDesktopRuntime, pollIntervalMs: 400, releaseNotes: false }
  )
  const marked = async (answer: ReturnType<UpdateAdapter['check']>) => {
    const state = await answer
    return held && state.phase === 'failed' ? { ...state, held } : state
  }
  return {
    ...adapter,
    check: () => marked(adapter.check()),
    getStatus: () => marked(adapter.getStatus()),
    install: (version) => marked(adapter.install(version)),
  }
}

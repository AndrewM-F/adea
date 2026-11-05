// Desktop update surface for the browser app. On desktop the page is served by
// the Adea shell, which injects `window.__adeaDesktop` before the client boots
// (see apps/desktop/shell/src/bun/index.ts). The shell's command surface
// serves the framework update system (the framework desktop updater wired in apps/desktop/shell/src/bun/index.ts):
// signed channel descriptors, verified download and a staged swap.
import type { DesktopUpdateStatus } from '@adea-ai/app-framework/desktop-updater'
import { invoke, isDesktopRuntime } from './desktop-bridge'

export type DesktopUpdate = DesktopUpdateStatus

export { isDesktopRuntime }

export function getDesktopUpdateStatus(): Promise<DesktopUpdate> {
  return invoke<DesktopUpdate>('desktop_update_status')
}

export function checkDesktopUpdate(): Promise<DesktopUpdate> {
  return invoke<DesktopUpdate>('desktop_update_check')
}

export function installDesktopUpdate(expectedVersion: string): Promise<DesktopUpdate> {
  return invoke<DesktopUpdate>('desktop_update_install', {
    expectedVersion,
    approved: true,
    restart: true,
  })
}

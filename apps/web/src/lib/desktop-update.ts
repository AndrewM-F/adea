// Desktop update surface for the browser app. On desktop the page is served by
// the Adea shell, which injects `window.__adeaDesktop` before the client boots
// (see apps/desktop/shell/src/bun/index.ts). The shell's command surface
// serves the framework update system (the framework desktop updater wired in apps/desktop/shell/src/bun/index.ts):
// signed channel descriptors, verified download and a staged swap.
import { invoke, isDesktopRuntime } from './desktop-bridge'

export type DesktopUpdatePhase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'unavailable'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'installed'
  | 'failed'

export type DesktopUpdate = {
  current_version: string
  available_version: string | null
  release_date: string | null
  release_notes: string | null
  changelog: string
  github_url: string
  phase: DesktopUpdatePhase
  downloaded_bytes: number
  total_bytes: number | null
  error: string | null
  restart_required: boolean
}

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

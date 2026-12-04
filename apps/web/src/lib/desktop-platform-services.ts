// Desktop platform services for the single web UI: the shell-backed
// capabilities and preferences providers. Everything here is
// browser-safe and only resolves through the injected `window.__adeaDesktop`
// bridge, so the web lane never constructs them.
import type {
  AppIconService,
  CapabilityProvider,
  CapabilitySnapshot,
  CompletionSoundService,
  CustomCompletionSoundChoice,
  DeviceSyncService,
  DeviceSyncStatus,
  LoginItemService,
  LoginItemStatus,
  NotificationPermissionService,
  NotificationPermissionStatus,
  NotificationTestResult,
  SyncedBridge,
  SyncedBridgeContent,
} from '@adea-ai/workspace-ui/platform'

import { registerWindowSurfaceMirror } from '@adea-ai/app-framework/window-surface'
import { invoke } from './desktop-bridge'
import {
  createFencedDesktopSettingsProvider,
  createWindowSurfaceMirror,
} from './desktop-preferences-fenced'

/**
 * Local capability health as the native shell reports it. The shell caches the
 * snapshot behind a re-probe floor, so `force` is a user-visible refresh rather
 * than something a poll should pass.
 */
export const desktopCapabilityProvider: CapabilityProvider = Object.freeze({
  snapshot(options) {
    return invoke<CapabilitySnapshot>('capability_snapshot', { force: options?.force ?? false })
  },
})

/** The Dock icon colourway: the shell reports whether it could change the icon now. */
export const desktopAppIconService: AppIconService = Object.freeze({
  async apply(variant) {
    const result = await invoke<{ applied?: unknown } | null>('desktop_app_icon_apply', { variant })
    return result?.applied === true
  },
})

/** Settings › Open at login over the shell's `login_item_*` commands. */
export const desktopLoginItemService: LoginItemService = Object.freeze({
  status: () => invoke<LoginItemStatus>('login_item_status'),
  setEnabled: (enabled: boolean) => invoke<LoginItemStatus>('login_item_set', { enabled }),
})

/** Settings › Notifications: the OS permission, its pane and Send test, over `notifications_*`. */
export const desktopNotificationPermissionService: NotificationPermissionService = Object.freeze({
  status: () => invoke<NotificationPermissionStatus>('notifications_status'),
  openSettings: () => invoke('notifications_open_settings'),
  sendTest: () => invoke<NotificationTestResult>('notifications_send_test'),
})

/** Settings › Notifications › Completion sound over the shell's `completion_sound_*` commands. */
export const desktopCompletionSoundService: CompletionSoundService = Object.freeze({
  preview: (sound) => invoke('completion_sound_preview', { sound }),
  status: () => invoke<{ customName: string | null }>('completion_sound_status'),
  chooseCustom: () => invoke<CustomCompletionSoundChoice>('completion_sound_choose'),
})

/**
 * Settings › Device sync over the shell's `device_sync_*` commands. The shell
 * holds the folder: the renderer asks it to pick, show or sync the folder and
 * never sends a path.
 */
export const desktopDeviceSyncService: DeviceSyncService = Object.freeze({
  status: () => invoke<DeviceSyncStatus>('device_sync_status'),
  setEnabled: (enabled: boolean) =>
    invoke<DeviceSyncStatus>('device_sync_set_enabled', { enabled }),
  chooseFolder: () => invoke<DeviceSyncStatus>('device_sync_choose_folder'),
  revealFolder: async () => {
    await invoke('device_sync_reveal')
  },
  syncNow: () => invoke<DeviceSyncStatus>('device_sync_now'),
  synced: Object.freeze({
    refresh: () =>
      invoke<Awaited<ReturnType<SyncedBridge['refresh']>>>('device_sync_synced_refresh'),
    open: (id: string) => invoke<SyncedBridgeContent>('device_sync_synced_open', { id }),
    download: (id: string) => invoke<{ bytes: string }>('device_sync_synced_download', { id }),
  }),
})

export const createDesktopSettingsProvider = createFencedDesktopSettingsProvider

// Each command is named at its call site, so the IPC boundary check sees every one the client uses.
export const desktopSettingsProvider = createDesktopSettingsProvider((command, args) => {
  switch (command) {
    case 'desktop_preferences_snapshot':
      return invoke('desktop_preferences_snapshot')
    case 'desktop_preferences_compare_save':
      return invoke('desktop_preferences_compare_save', args)
    case 'desktop_preferences_fence':
      return invoke('desktop_preferences_fence')
  }
})

/**
 * Mirror the glass appearance setting into the persisted workspace
 * preferences. The native shell reads `windowSurface` from that file when it
 * creates the window, so 'Frosted' makes the whole desktop window
 * see-through (macOS) — applied at creation, so a change lands on relaunch.
 * A failed mirror is retried once; a persistent notice offers another retry.
 */
export function registerDesktopWindowSurfaceMirror(): void {
  let dismiss: (() => void) | undefined
  // Bumped by every clear, so a notice still loading for an older failure never appears.
  let noticeGeneration = 0
  const clearNotice = () => {
    noticeGeneration += 1
    dismiss?.()
    dismiss = undefined
  }
  const mirror = createWindowSurfaceMirror(
    desktopSettingsProvider.updateWindowSurface,
    500,
    desktopSettingsProvider.whenSettled,
    (_surface, retry) => {
      clearNotice()
      const generation = noticeGeneration
      // The notice is UI (Solid JSX): loaded only when needed, which keeps this module importable
      // outside the web client, as the desktop shell's preference tests do.
      void import('../components/desktop-surface-notice').then(
        ({ showDesktopSurfaceMirrorFailure }) => {
          if (generation !== noticeGeneration) return
          dismiss = showDesktopSurfaceMirrorFailure(() => {
            clearNotice()
            retry()
          })
        }
      )
    }
  )
  registerWindowSurfaceMirror((surface) => {
    clearNotice()
    mirror(surface)
  })
}

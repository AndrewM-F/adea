// Desktop platform services for the single web UI: the shell-backed
// capabilities and preferences providers. Everything here is
// browser-safe and only resolves through the injected `window.__adeaDesktop`
// bridge, so the web lane never constructs them.
import type {
  AppIconService,
  CapabilityProvider,
  CapabilitySnapshot,
  DeviceSyncService,
  DeviceSyncStatus,
  LoginItemService,
  LoginItemStatus,
  SyncedBridge,
  SyncedBridgeContent,
  WorkspacePreferences,
  WorkspaceSettingsProvider,
} from '@adea-ai/workspace-ui/platform'

import { normalizeWorkspacePreferences } from '@adea-ai/workspace-ui/preferences'

import { registerWindowSurfaceMirror } from '@adea-ai/app-framework/window-surface'
import { invoke } from './desktop-bridge'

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

type DesktopPreferencesRequest = (
  command: 'desktop_preferences_load' | 'desktop_preferences_save',
  args?: Readonly<{ preferences: WorkspacePreferences }>
) => Promise<unknown>

/** The shell returns an acknowledgement, not preferences, after a successful write. */
export function createDesktopSettingsProvider(
  request: DesktopPreferencesRequest
): WorkspaceSettingsProvider {
  return Object.freeze({
    async load() {
      // A fresh profile has no preferences file; persisted JSON is untrusted.
      return normalizeWorkspacePreferences(await request('desktop_preferences_load'))
    },
    async save(preferences) {
      const normalized = normalizeWorkspacePreferences(preferences)
      await request('desktop_preferences_save', { preferences: normalized })
      return normalized
    },
  })
}

export const desktopSettingsProvider = createDesktopSettingsProvider((command, args) =>
  command === 'desktop_preferences_load'
    ? invoke('desktop_preferences_load')
    : invoke('desktop_preferences_save', args)
)

/**
 * Mirror the glass appearance setting into the persisted workspace
 * preferences. The native shell reads `windowSurface` from that file when it
 * creates the window, so 'Frosted' makes the whole desktop window
 * see-through (macOS) — applied at creation, so a change lands on relaunch.
 * Best effort by design: a failed mirror keeps the web copy authoritative.
 */
export function registerDesktopWindowSurfaceMirror(): void {
  registerWindowSurfaceMirror((surface) => {
    void desktopSettingsProvider
      .load()
      .then((preferences) =>
        desktopSettingsProvider.save({ ...preferences, windowSurface: surface })
      )
      .catch(() => undefined)
  })
}

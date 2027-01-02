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
  DeviceSyncKind,
  DeviceSyncService,
  DeviceSyncStatus,
  LoginItemService,
  LoginItemStatus,
  NotificationPermissionService,
  NotificationPermissionStatus,
  NotificationTestResult,
  SyncedBridge,
  SyncedBridgeContent,
  WindowCaptureOutcome,
  WindowCaptureService,
  WindowCaptureStatus,
} from '@adea-ai/workspace-ui/platform'
import type {
  WindowCaptureImage,
  WindowCaptureReviewService,
} from '@adea-ai/dev-view/window-capture'

import {
  registerWindowOpacityService,
  reportWindowOpacity,
} from '@adea-ai/workspace-ui/window-opacity'
import { invoke, listen } from './desktop-bridge'
import {
  createFencedDesktopSettingsProvider,
  createWindowOpacityMirror,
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

/**
 * Settings › App › Capture a window over the shell's `desktop_window_capture_*` commands
 * (adea#406). The Screen Recording pane opens through the shared permissions command.
 */
export const desktopWindowCaptureService: WindowCaptureService = Object.freeze({
  status: () => invoke<WindowCaptureStatus>('desktop_window_capture_status'),
  setSettings: (settings) =>
    invoke<WindowCaptureStatus>('desktop_window_capture_settings_set', settings),
  captureNow: () => invoke<WindowCaptureOutcome>('desktop_window_capture_start'),
  cancel: async () => {
    await invoke('desktop_window_capture_cancel')
  },
  watch: (listener) => watchWindowCapture((state) => listener(state.capturing)),
  openPermissionSettings: async () => {
    await invoke('desktop_permissions_open_settings', { permissionId: 'screen_recording' })
  },
})

/** A pick starting or ending in the shell (`desktop-window-capture-state`, adea#406). */
export type WindowCaptureState = Readonly<{
  capturing: boolean
  /** The ADEA window the pick reports to. */
  windowId: string
  /** Who started it: the shortcut's result is the window's to report, Capture now's is Settings'. */
  origin: 'shortcut' | 'settings'
  /** How it ended; absent while it runs. */
  status?: WindowCaptureOutcome['status']
}>

/** Follows picks as the shell announces them; returns the unsubscribe. */
export function watchWindowCapture(listener: (state: WindowCaptureState) => void): () => void {
  let stopped = false
  let unlisten: (() => void) | undefined
  void listen<Record<string, unknown> | null>('desktop-window-capture-state', (event) => {
    const payload = event?.payload
    if (stopped || !payload) return
    const capturing = payload.capturing
    if (typeof capturing !== 'boolean') return
    const windowIdValue = payload.windowId
    const windowId = typeof windowIdValue === 'string' ? windowIdValue : 'main'
    const origin = payload.origin === 'shortcut' ? 'shortcut' : 'settings'
    const status = payload.status
    listener(
      typeof status === 'string'
        ? { capturing, windowId, origin, status: status as WindowCaptureOutcome['status'] }
        : { capturing, windowId, origin }
    )
  }).then(
    (dispose) => {
      if (stopped) dispose()
      else unlisten = dispose
    },
    () => undefined
  )
  return () => {
    stopped = true
    unlisten?.()
  }
}

/** The capture review's one-time handover and its discard. */
export const desktopWindowCaptureReviewService: WindowCaptureReviewService = Object.freeze({
  take: (captureId: string) =>
    invoke<WindowCaptureImage>('desktop_window_capture_take', { captureId }),
  discard: async (captureId: string) => {
    await invoke('desktop_window_capture_discard', { captureId })
  },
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

/** Settings › Cloud sync over the shell's `device_sync_*` commands. */
export const desktopDeviceSyncService: DeviceSyncService = Object.freeze({
  status: () => invoke<DeviceSyncStatus>('device_sync_status'),
  setKind: (kind: DeviceSyncKind, enabled: boolean) =>
    invoke<DeviceSyncStatus>('device_sync_set_kind', { kind, enabled }),
  syncNow: () => invoke<DeviceSyncStatus>('device_sync_now'),
  deleteCopy: () => invoke<DeviceSyncStatus>('device_sync_delete_copy'),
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

const WINDOW_OPACITY_CHANGED_EVENT = 'window-opacity-changed'

// Loaded lazily so this module stays importable outside the web client, but cached so repeated
// registrations (hot reload, tests) reuse one module load. A failed load is retried.
type WindowLayersModule = typeof import('./window-layers')
let windowLayersLoad: Promise<WindowLayersModule> | undefined
function loadWindowLayers(): Promise<WindowLayersModule> {
  if (!windowLayersLoad) {
    const loading = import('./window-layers')
    windowLayersLoad = loading
    void loading.catch(() => {
      if (windowLayersLoad === loading) windowLayersLoad = undefined
    })
  }
  return windowLayersLoad
}

/**
 * Appearance › Window Opacity on the desktop. A pick is saved as `windowOpacity` in the persisted
 * workspace preferences; the shell re-reads it after the save and fades the whole window at once,
 * then reports the new state. The row reads the shell's report: one snapshot at start, then every
 * `window-opacity-changed` (also sent when Omarchy's own Window Opacity changes). A failed save is
 * retried once; a persistent notice offers another retry. Returns the function that stops it.
 */
export function registerDesktopWindowOpacity(): () => void {
  let dismiss: (() => void) | undefined
  // Bumped by every clear, so a notice still loading for an older failure never appears.
  let noticeGeneration = 0
  const clearNotice = () => {
    noticeGeneration += 1
    dismiss?.()
    dismiss = undefined
  }
  const showFailure = (retry: () => void) => {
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
  let levelSave: Promise<void> | undefined
  const mirror = createWindowOpacityMirror(
    (choice) => (levelSave = desktopSettingsProvider.updateWindowOpacity(choice)),
    500,
    desktopSettingsProvider.whenSettled,
    (_choice, retry) => showFailure(retry)
  )
  // A slider saves once it rests (each save re-fades the window), not on every step.
  const timers = new Set<() => void>()
  const onceRested = (update: (value: number | null) => Promise<void>) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let latest = 0
    timers.add(() => clearTimeout(timer))
    return (value: number | null) => {
      const mine = ++latest
      const save = (): Promise<void> =>
        update(value).catch(() => {
          if (mine === latest) showFailure(() => void save())
        })
      clearNotice()
      clearTimeout(timer)
      return new Promise<void>((resolve) => {
        timer = setTimeout(() => resolve(save()), 120)
      })
    }
  }
  registerWindowOpacityService({
    save(choice) {
      clearNotice()
      mirror(choice)
      return levelSave
    },
    saveTransparency: onceRested(desktopSettingsProvider.updateWindowTransparency),
    saveGlass: onceRested(desktopSettingsProvider.updateWindowGlass),
  })

  let disposed = false
  // Where the shell layers the page (macOS), the page paints the level itself.
  let stopLayers: (() => void) | undefined
  void loadWindowLayers()
    .then(({ applyWindowLayers }) => {
      if (!disposed && typeof document !== 'undefined') stopLayers = applyWindowLayers()
    })
    .catch(() => undefined)
  // A change heard first is newer than the snapshot still on its way.
  let heard = false
  let unlisten: (() => void) | undefined
  void Promise.resolve()
    .then(() =>
      listen<unknown>(WINDOW_OPACITY_CHANGED_EVENT, (event) => {
        heard = true
        reportWindowOpacity(event?.payload)
      })
    )
    .then((stop) => {
      if (disposed) return stop()
      unlisten = stop
    })
    .catch(() => undefined)
  // A shell that predates the command answers with an error: the row stays hidden.
  void Promise.resolve()
    .then(() => invoke<unknown>('window_opacity_snapshot'))
    .then((snapshot) => {
      if (!disposed && !heard) reportWindowOpacity(snapshot)
    })
    .catch(() => undefined)
  return () => {
    disposed = true
    for (const stop of timers) stop()
    unlisten?.()
    stopLayers?.()
    registerWindowOpacityService(undefined)
  }
}

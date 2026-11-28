// Settings › Input & notifications › Notifications, the shell side: whether this computer lets
// ADEA's notifications through, the system pane that changes it, and a test notification sent the
// way every other one is (`Utils.showNotification`).
//
// macOS answers from UNUserNotificationCenter, the center Electrobun posts through
// (desktop-permissions.ts). Windows has no per-app answer the shell can trust, so it reports only
// the one switch that turns every app's notifications off. Linux has none at all, so its state is
// `unknown` and the renderer shows no status. The panes are fixed strings; the renderer only asks.
import {
  createHostCommandRunner,
  type HostCommandRunner,
  type MacPermissionService,
} from '../desktop-permissions'
import type {
  NativeNotificationApi,
  NativeNotificationRequestStatus,
} from './harness-run-notifications'

export type NotificationPermissionState = 'granted' | 'denied' | 'not_determined' | 'unknown'

type NotificationPermissionStatus = Readonly<{
  state: NotificationPermissionState
  /** Whether `notifications_open_settings` can open this platform's notifications pane. */
  canOpenSettings: boolean
}>

type NotificationTestResult =
  | Readonly<{ sent: true }>
  | Readonly<{ sent: false; reason: 'denied' | 'unavailable' | 'not_allowed' }>

/** The one notifications pane per platform; nothing from the renderer reaches the opener. */
export const NOTIFICATION_SETTINGS_PANES: Readonly<Partial<Record<NodeJS.Platform, string>>> =
  Object.freeze({
    darwin: 'x-apple.systempreferences:com.apple.preference.notifications',
    win32: 'ms-settings:notifications',
  })

/** Windows' switch for every app's notifications (Settings › System › Notifications). */
export const WINDOWS_TOAST_QUERY = Object.freeze([
  'reg',
  'query',
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications',
  '/v',
  'ToastEnabled',
])

const ANSWER_WAIT_MS = 4_000
const ANSWER_POLL_MS = 250

export const TEST_NOTIFICATION_BODY = 'This is a test notification.'

/** The notifications row of a macOS permission report, as the settings row names it. */
export function notificationStateFromMacState(
  state: 'granted' | 'denied' | 'not_determined' | 'unavailable'
): NotificationPermissionState {
  return state === 'unavailable' ? 'unknown' : state
}

/**
 * `reg query` output for ToastEnabled. Only an explicit 0 proves notifications are off; an
 * unset value is Windows' default (on), but per-app switches still apply, so it stays unknown.
 */
export function notificationStateFromWindowsToast(
  outcome: Readonly<{ exitCode: number | null; stdout: string }>
): NotificationPermissionState {
  if (outcome.exitCode !== 0) return 'unknown'
  const value = /ToastEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(outcome.stdout)?.[1]
  return value !== undefined && Number.parseInt(value, 16) === 0 ? 'denied' : 'unknown'
}

/** Fixed, value-free OS request for Send test. */
function requestNativeTestNotification(
  api: NativeNotificationApi | undefined,
  options: Readonly<{ sound?: boolean }> = {}
): NativeNotificationRequestStatus {
  if (!api || typeof api.showNotification !== 'function')
    return { status: 'unavailable', reason: 'api_missing' }
  try {
    api.showNotification({
      title: 'ADEA',
      body: TEST_NOTIFICATION_BODY,
      ...(options.sound === false ? { silent: true } : {}),
    })
    return { status: 'requested' }
  } catch {
    return { status: 'unavailable', reason: 'request_failed' }
  }
}

export type NotificationPermission = Readonly<{
  status(): Promise<NotificationPermissionStatus>
  openSettings(): Promise<Readonly<{ opened: true }>>
  sendTest(): Promise<NotificationTestResult>
}>

export function createNotificationPermission(input: {
  platform?: NodeJS.Platform
  macPermissions: Pick<MacPermissionService, 'probe' | 'openSettings'>
  /** The native notification API (Electrobun's `Utils`); absent, Send test reports unavailable. */
  api?: NativeNotificationApi
  /** Whether the person wants the system sound (Play a sound). */
  sound?: () => boolean
  run?: HostCommandRunner
  /** How long Send test waits for macOS to answer a first request (tests shorten it). */
  answerWaitMs?: number
  sleep?: (ms: number) => Promise<void>
}): NotificationPermission {
  const platform = input.platform ?? process.platform
  const run = input.run ?? createHostCommandRunner()
  const pane = NOTIFICATION_SETTINGS_PANES[platform]

  async function state(): Promise<NotificationPermissionState> {
    try {
      if (platform === 'darwin') {
        const report = await input.macPermissions.probe('notifications')
        return notificationStateFromMacState(report.state)
      }
      if (platform === 'win32')
        return notificationStateFromWindowsToast(await run(WINDOWS_TOAST_QUERY))
    } catch {
      // A read that fails says nothing; the row hides its status.
    }
    return 'unknown'
  }

  return Object.freeze<NotificationPermission>({
    async status() {
      return { state: await state(), canOpenSettings: pane !== undefined }
    },
    async openSettings() {
      if (platform === 'darwin') {
        await input.macPermissions.openSettings('notifications')
        return { opened: true as const }
      }
      if (!pane) throw new Error('notification_settings_unavailable')
      const outcome = await run(['rundll32', 'url.dll,FileProtocolHandler', pane])
      if (outcome.spawnFailed || (outcome.exitCode !== null && outcome.exitCode !== 0))
        throw new Error('could not open notification settings')
      return { opened: true as const }
    },
    async sendTest() {
      // macOS drops a denied app's notifications without a word, so say so instead of sending.
      const before = await state()
      if (before === 'denied') return { sent: false, reason: 'denied' }
      const request = requestNativeTestNotification(input.api, { sound: input.sound?.() ?? true })
      if (request.status !== 'requested') return { sent: false, reason: 'unavailable' }
      if (platform !== 'darwin' || before === 'granted') return { sent: true }
      // A first notification makes macOS ask. Only its answer says whether anything was shown: an
      // app macOS will not let ask (an unsigned or ad-hoc build) stays not determined and shows
      // nothing, so it must not read as sent.
      const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms))
      const deadline = Date.now() + (input.answerWaitMs ?? ANSWER_WAIT_MS)
      for (;;) {
        const after = await state()
        if (after === 'granted') return { sent: true }
        if (after === 'denied') return { sent: false, reason: 'denied' }
        if (Date.now() >= deadline) return { sent: false, reason: 'not_allowed' }
        await sleep(ANSWER_POLL_MS)
      }
    },
  })
}

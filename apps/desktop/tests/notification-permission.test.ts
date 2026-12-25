// Settings › Notifications, the shell side (notification-permission.ts): the OS answer mapped to
// the row's state on each platform, the fixed notifications panes, Send test on the normal
// notification path, and the three bridge commands. Every host call is scripted.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCommandSurface } from '../shell/src/commands'
import type { HostCommandOutcome } from '../shell/src/desktop-permissions'
import type { NativeNotificationRequest } from '../shell/src/notifications/harness-run-notifications'
import { createNativeActivityDestination } from '../shell/src/notifications/native-activity-destination'
import {
  NOTIFICATION_SETTINGS_PANES,
  TEST_NOTIFICATION_BODY,
  WINDOWS_TOAST_QUERY,
  createNotificationPermission,
  linuxTestNotificationArgv,
  linuxTestResult,
  notificationStateFromMacState,
  notificationStateFromWindowsToast,
  type NotificationPermission,
} from '../shell/src/notifications/notification-permission'
import type {
  MacPermissionReport,
  MacPermissionState,
} from '../../../packages/types/src/desktop-permissions'

function outcome(patch: Partial<HostCommandOutcome>): HostCommandOutcome {
  return { exitCode: 0, stdout: '', stderr: '', timedOut: false, spawnFailed: false, ...patch }
}

function macPermissions(state: MacPermissionState | (() => never)) {
  const opened: string[] = []
  return {
    opened,
    probe: async (id: string): Promise<MacPermissionReport> => {
      if (typeof state === 'function') state()
      return {
        id: id as MacPermissionReport['id'],
        state: state as MacPermissionState,
        probedAt: '2026-01-01T00:00:00.000Z',
      }
    },
    openSettings: async (id: string) => {
      opened.push(id)
      return { permissionId: 'notifications' as const, settingsUrl: 'x-apple.systempreferences:x' }
    },
  }
}

function recordingApi(fail = false) {
  const shown: NativeNotificationRequest[] = []
  return {
    shown,
    api: {
      showNotification: (request: NativeNotificationRequest) => {
        if (fail) throw new Error('native failure')
        shown.push(request)
      },
    },
  }
}

const unusedRunner = async () => {
  throw new Error('no host command expected')
}

describe('notification permission status mapping', () => {
  test('macOS report states become the row states; unavailable shows nothing', () => {
    expect(notificationStateFromMacState('granted')).toBe('granted')
    expect(notificationStateFromMacState('denied')).toBe('denied')
    expect(notificationStateFromMacState('not_determined')).toBe('not_determined')
    expect(notificationStateFromMacState('unavailable')).toBe('unknown')
  })

  test('Windows reports denied only for an explicit ToastEnabled of 0', () => {
    const toast = (value: string) =>
      outcome({
        stdout: `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications\r\n    ToastEnabled    REG_DWORD    ${value}\r\n\r\n`,
      })
    expect(notificationStateFromWindowsToast(toast('0x0'))).toBe('denied')
    // On for every app still leaves each app's own switch, which the shell cannot read.
    expect(notificationStateFromWindowsToast(toast('0x1'))).toBe('unknown')
    // An unset value (reg exits 1) is Windows' default.
    expect(notificationStateFromWindowsToast(outcome({ exitCode: 1 }))).toBe('unknown')
    expect(notificationStateFromWindowsToast(outcome({ stdout: 'garbage' }))).toBe('unknown')
  })

  test('each platform has at most one fixed pane', () => {
    expect(NOTIFICATION_SETTINGS_PANES).toEqual({
      darwin: 'x-apple.systempreferences:com.apple.preference.notifications',
      win32: 'ms-settings:notifications',
    })
  })
})

describe('notification permission service', () => {
  test('macOS reads the notifications row and opens its pane through the permission service', async () => {
    for (const [state, expected] of [
      ['granted', 'granted'],
      ['denied', 'denied'],
      ['not_determined', 'not_determined'],
      ['unavailable', 'unknown'],
    ] as const) {
      const permissions = macPermissions(state)
      const service = createNotificationPermission({
        platform: 'darwin',
        macPermissions: permissions,
        run: unusedRunner,
      })
      expect(await service.status()).toEqual({ state: expected, canOpenSettings: true })
      await service.openSettings()
      expect(permissions.opened).toEqual(['notifications'])
    }
  })

  test('a failed read shows no status instead of a guess', async () => {
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: macPermissions(() => {
        throw new Error('probe failed')
      }),
      run: unusedRunner,
    })
    expect(await service.status()).toEqual({ state: 'unknown', canOpenSettings: true })
  })

  test('Windows asks the registry and opens ms-settings with fixed argv', async () => {
    const calls: (readonly string[])[] = []
    const service = createNotificationPermission({
      platform: 'win32',
      macPermissions: macPermissions('granted'),
      run: async (argv) => {
        calls.push(argv)
        return argv[0] === 'reg'
          ? outcome({ stdout: '    ToastEnabled    REG_DWORD    0x0' })
          : outcome({})
      },
    })
    expect(await service.status()).toEqual({ state: 'denied', canOpenSettings: true })
    await service.openSettings()
    expect(calls).toEqual([
      WINDOWS_TOAST_QUERY,
      ['rundll32', 'url.dll,FileProtocolHandler', 'ms-settings:notifications'],
    ])
  })

  test('a Windows opener failure is refused', async () => {
    const service = createNotificationPermission({
      platform: 'win32',
      macPermissions: macPermissions('granted'),
      run: async () => outcome({ spawnFailed: true, exitCode: null }),
    })
    await expect(service.openSettings()).rejects.toThrow('could not open notification settings')
  })

  test('Linux has no status and no pane', async () => {
    const service = createNotificationPermission({
      platform: 'linux',
      macPermissions: macPermissions('granted'),
      run: unusedRunner,
    })
    expect(await service.status()).toEqual({ state: 'unknown', canOpenSettings: false })
    await expect(service.openSettings()).rejects.toThrow('notification_settings_unavailable')
  })

  test('Send test posts one fixed notification, silent only when the sound is off', async () => {
    const { api, shown } = recordingApi()
    let sound = true
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: macPermissions('granted'),
      api,
      sound: () => sound,
      run: unusedRunner,
    })
    expect(await service.sendTest()).toEqual({ sent: true })
    sound = false
    expect(await service.sendTest()).toEqual({ sent: true })
    expect(shown).toEqual([
      { title: 'ADEA', body: TEST_NOTIFICATION_BODY },
      { title: 'ADEA', body: TEST_NOTIFICATION_BODY, silent: true },
    ])
  })

  test('a first Send test is sent only once macOS answers allowed', async () => {
    const { api, shown } = recordingApi()
    const answers: MacPermissionState[] = ['not_determined', 'not_determined', 'granted']
    const permissions = macPermissions('not_determined')
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: {
        ...permissions,
        probe: async (id: string) => ({
          ...(await permissions.probe(id)),
          state: answers.shift() ?? 'granted',
        }),
      },
      api,
      sleep: async () => {},
      run: unusedRunner,
    })
    expect(await service.sendTest()).toEqual({ sent: true })
    expect(shown).toHaveLength(1)
  })

  test('a first Send test macOS never asks about is not reported as sent', async () => {
    const { api, shown } = recordingApi()
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: macPermissions('not_determined'),
      api,
      answerWaitMs: 0,
      sleep: async () => {},
      run: unusedRunner,
    })
    expect(await service.sendTest()).toEqual({ sent: false, reason: 'not_allowed' })
    expect(shown).toHaveLength(1)
  })

  test('Send test says denied instead of posting into a switched-off app', async () => {
    const { api, shown } = recordingApi()
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: macPermissions('denied'),
      api,
      run: unusedRunner,
    })
    expect(await service.sendTest()).toEqual({ sent: false, reason: 'denied' })
    expect(shown).toEqual([])
  })

  test('Send test reports unavailable when the native API is missing or throws', async () => {
    const missing = createNotificationPermission({
      platform: 'win32',
      macPermissions: macPermissions('granted'),
      run: async () => outcome({ exitCode: 1 }),
    })
    expect(await missing.sendTest()).toEqual({ sent: false, reason: 'unavailable' })
    const throwing = createNotificationPermission({
      platform: 'win32',
      macPermissions: macPermissions('granted'),
      api: recordingApi(true).api,
      run: async () => outcome({ exitCode: 1 }),
    })
    expect(await throwing.sendTest()).toEqual({ sent: false, reason: 'unavailable' })
  })

  // Andrew, Dec 4: "I have notifications enabled but the test notification did not work."
  // Electrobun posts through UNUserNotificationCenter with no delegate, and macOS shows no banner
  // for the frontmost app's notifications without one; Send test is always clicked in front.
  test('macOS Send test asks for foreground banners before it posts', async () => {
    const order: string[] = []
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: macPermissions('granted'),
      api: {
        showNotification: () => {
          order.push('show')
        },
      },
      presentInForeground: () => {
        order.push('present')
        return true
      },
      run: unusedRunner,
    })
    expect(await service.sendTest()).toEqual({ sent: true })
    expect(order).toEqual(['present', 'show'])
  })

  test('a presenter that cannot install still sends the test', async () => {
    const { api, shown } = recordingApi()
    const service = createNotificationPermission({
      platform: 'darwin',
      macPermissions: macPermissions('granted'),
      api,
      presentInForeground: () => {
        throw new Error('no bundle')
      },
      run: unusedRunner,
    })
    expect(await service.sendTest()).toEqual({ sent: true })
    expect(shown).toHaveLength(1)
  })

  test('Linux Send test runs notify-send itself and reports what it answered', async () => {
    const { api, shown } = recordingApi()
    const argvs: (readonly string[])[] = []
    let next = outcome({})
    let sound = true
    const service = createNotificationPermission({
      platform: 'linux',
      macPermissions: macPermissions('granted'),
      api,
      sound: () => sound,
      run: async (argv) => {
        argvs.push(argv)
        return next
      },
    })
    expect(await service.sendTest()).toEqual({ sent: true })
    sound = false
    next = outcome({ spawnFailed: true, exitCode: null })
    expect(await service.sendTest()).toEqual({ sent: false, reason: 'no_notifier' })
    next = outcome({ exitCode: 1, stderr: 'GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown' })
    expect(await service.sendTest()).toEqual({ sent: false, reason: 'no_service' })
    expect(argvs).toEqual([
      ['notify-send', '--app-name=ADEA', 'ADEA', TEST_NOTIFICATION_BODY],
      ['notify-send', '--app-name=ADEA', '--urgency=low', 'ADEA', TEST_NOTIFICATION_BODY],
      ['notify-send', '--app-name=ADEA', '--urgency=low', 'ADEA', TEST_NOTIFICATION_BODY],
    ])
    // Electrobun's own notify-send call ignores its exit status, so it is not used for the test.
    expect(shown).toEqual([])
  })

  test('notify-send outcomes map to one reason each', () => {
    const base = { exitCode: 0, spawnFailed: false, timedOut: false }
    expect(linuxTestResult(base)).toEqual({ sent: true })
    expect(linuxTestResult({ ...base, exitCode: null, spawnFailed: true })).toEqual({
      sent: false,
      reason: 'no_notifier',
    })
    expect(linuxTestResult({ ...base, exitCode: 1 })).toEqual({ sent: false, reason: 'no_service' })
    expect(linuxTestResult({ ...base, exitCode: null, timedOut: true })).toEqual({
      sent: false,
      reason: 'unavailable',
    })
    expect(linuxTestNotificationArgv(true)).not.toContain('--urgency=low')
  })
})

describe('notification permission commands', () => {
  function withSurface(
    options: Parameters<typeof createCommandSurface>[1],
    body: (invoke: ReturnType<typeof createCommandSurface>) => Promise<void>
  ) {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-notification-permission-'))
    return body(createCommandSurface(dataDir, options)).finally(() =>
      rmSync(dataDir, { force: true, recursive: true })
    )
  }

  test('the three commands answer through the injected service', async () => {
    const calls: string[] = []
    const notificationPermission: NotificationPermission = {
      status: async () => {
        calls.push('status')
        return { state: 'denied', canOpenSettings: true }
      },
      openSettings: async () => {
        calls.push('openSettings')
        return { opened: true }
      },
      sendTest: async () => {
        calls.push('sendTest')
        return { sent: false, reason: 'denied' }
      },
    }
    await withSurface({ notificationPermission }, async (invoke) => {
      expect(await invoke('notifications_status')).toEqual({
        ok: true,
        value: { state: 'denied', canOpenSettings: true },
      })
      expect(await invoke('notifications_open_settings')).toEqual({
        ok: true,
        value: { opened: true },
      })
      expect(await invoke('notifications_send_test')).toEqual({
        ok: true,
        value: { sent: false, reason: 'denied' },
      })
    })
    expect(calls).toEqual(['status', 'openSettings', 'sendTest'])
  })

  test('the default surface sends the test through the native API it was given', async () => {
    const { api, shown } = recordingApi()
    await withSurface(
      {
        notificationApi: api,
        macPermissions: {
          ...macPermissions('granted'),
          snapshot: async () => {
            throw new Error('not expected')
          },
          settingsUrl: () => '',
          request: async () => {
            throw new Error('not expected')
          },
        },
      },
      async (invoke) => {
        const answer = await invoke('notifications_send_test')
        // Linux's test runs notify-send itself (whatever this host has), never the native API.
        if (process.platform === 'linux') expect(answer).toMatchObject({ ok: true })
        else expect(answer).toEqual({ ok: true, value: { sent: true } })
      }
    )
    expect(shown.map((request) => request.body)).toEqual(
      process.platform === 'linux' ? [] : [TEST_NOTIFICATION_BODY]
    )
  })

  test('notifications allowed again in Settings reach the next update at once', async () => {
    let answer: MacPermissionState = 'denied'
    const native = createNativeActivityDestination({
      api: () => ({ showNotification: () => undefined }),
      settings: () => ({ enabledKinds: new Set(), sound: true, completionSound: 'off' }),
      playCompletion: async () => true,
      permission: async () => (await permission.status()).state,
    })
    const permission = createNotificationPermission({
      platform: 'darwin',
      macPermissions: {
        ...macPermissions('denied'),
        probe: async () => ({ ...(await macPermissions(answer).probe('notifications')) }),
      },
      onState: (state) => native.permissionRead(state),
    })
    await native.refresh()
    expect(native.state()).toBe('muted')
    // The person allows them in System Settings and comes back: the Permission row reads again.
    answer = 'granted'
    expect((await permission.status()).state).toBe('granted')
    expect(native.state()).toBe('ready')
  })

  test('a failure in the service degrades to an error result', async () => {
    await withSurface(
      {
        notificationPermission: {
          status: async () => ({ state: 'unknown', canOpenSettings: false }),
          openSettings: async () => {
            throw new Error('notification_settings_unavailable')
          },
          sendTest: async () => ({ sent: true }),
        },
      },
      async (invoke) => {
        expect(await invoke('notifications_open_settings')).toEqual({
          ok: false,
          error: 'notification_settings_unavailable',
        })
      }
    )
  })
})

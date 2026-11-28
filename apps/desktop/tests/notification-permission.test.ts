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
import {
  NOTIFICATION_SETTINGS_PANES,
  TEST_NOTIFICATION_BODY,
  WINDOWS_TOAST_QUERY,
  createNotificationPermission,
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
      platform: 'linux',
      macPermissions: macPermissions('granted'),
      run: unusedRunner,
    })
    expect(await missing.sendTest()).toEqual({ sent: false, reason: 'unavailable' })
    const throwing = createNotificationPermission({
      platform: 'linux',
      macPermissions: macPermissions('granted'),
      api: recordingApi(true).api,
      run: unusedRunner,
    })
    expect(await throwing.sendTest()).toEqual({ sent: false, reason: 'unavailable' })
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
        expect(await invoke('notifications_send_test')).toEqual({
          ok: true,
          value: { sent: true },
        })
      }
    )
    expect(shown.map((request) => request.body)).toEqual([TEST_NOTIFICATION_BODY])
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

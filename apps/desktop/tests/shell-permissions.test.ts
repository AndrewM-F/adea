// macOS permission probes (issue #471): the registry's outcome mapping, the
// fixed-argv discipline, the settings deep-link table, and the two bridge
// commands, all against scripted runners — the host is never probed in tests
// and no fixture status can reach a production path (Dev Runtime spec,
// "macOS permissions onboarding").
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PROBE_TIMEOUT_MS,
  SETTINGS_PANES,
  createHostCommandRunner,
  createMacPermissionService,
  type HostCommandOutcome,
  type HostCommandRunner,
} from '../shell/src/desktop-permissions'
import { createCommandSurface } from '../shell/src/commands'
import { CFunction, FFIType, JSCallback, ptr, read, type Pointer } from 'bun:ffi'
import {
  FOREGROUND_PRESENTATION_OPTIONS,
  compileForegroundPresenter,
  compileNotificationSettingsHelper,
  createNativeMacPermissions,
  installForegroundNotificationPresenter,
  microphoneAuthorizationFrom,
  notificationAnswerFrom,
  notificationAuthorizationFrom,
  type MicrophoneAuthorization,
  type NativeMacPermissions,
  type NotificationAuthorization,
} from '../shell/src/mac-permissions-native'
import {
  macPermissionIds,
  type MacPermissionReport,
} from '../../../packages/types/src/desktop-permissions'

function outcome(patch: Partial<HostCommandOutcome>): HostCommandOutcome {
  return { exitCode: 0, stdout: '', stderr: '', timedOut: false, spawnFailed: false, ...patch }
}

/** A runner that replays scripted outcomes in order and records every argv. */
function scriptedRunner(script: HostCommandOutcome[]): {
  run: HostCommandRunner
  argvCalls: readonly (readonly string[])[]
} {
  const argvCalls: string[][] = []
  return {
    argvCalls,
    run: async (argv) => {
      argvCalls.push([...argv])
      return script[argvCalls.length - 1] ?? outcome({})
    },
  }
}

const ACCESSIBILITY_ARGV = [
  '/usr/bin/osascript',
  '-e',
  'tell application "System Events" to count processes',
]
const AUTOMATION_ARGV = ['/usr/bin/osascript', '-e', 'tell application "Finder" to get name']
// The #624 screen-recording preflight: a non-prompting CoreGraphics
// preflight for the responsible process, via the JXA ObjC bridge.
const SCREEN_RECORDING_ARGV = [
  '/usr/bin/osascript',
  '-l',
  'JavaScript',
  '-e',
  'ObjC.import("CoreGraphics"); ' +
    'ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]); ' +
    '$.CGPreflightScreenCaptureAccess()',
]
// The owner-reported request dispatch: opening Screen Recording settings must
// ASK macOS first (CGRequestScreenCaptureAccess), because the pane's TCC list
// only contains apps that requested capture themselves — `open` never does.
const SCREEN_RECORDING_REQUEST_ARGV = [
  '/usr/bin/osascript',
  '-l',
  'JavaScript',
  '-e',
  'ObjC.import("CoreGraphics"); ' +
    'ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]); ' +
    '$.CGRequestScreenCaptureAccess()',
]

function stateFor(service: ReturnType<typeof createMacPermissionService>, id: string) {
  return service.snapshot({ force: true }).then((snapshot) => {
    const report = snapshot.permissions.find((entry) => entry.id === id)
    if (!report) throw new Error(`missing report for ${id}`)
    return report
  })
}

describe('macOS permission probes', () => {
  test('probes exactly the permissions this lane supports, with fixed argv', async () => {
    const runner = scriptedRunner([
      outcome({}),
      // The screen-recording preflight answers; notifications and microphone
      // have no argv to run, so only three calls ever reach the runner.
      outcome({ stdout: 'false' }),
      outcome({}),
    ])
    const service = createMacPermissionService({
      run: runner.run,
      platform: 'darwin',
      now: () => '2026-01-01T00:00:00.000Z',
    })
    const snapshot = await service.snapshot({ force: true })

    expect(snapshot.hostPlatform).toBe('macos')
    expect(snapshot.permissions.map((report) => report.id)).toEqual([...macPermissionIds])
    // Three real probes ran; the rest are typed-unavailable, never guessed.
    expect(runner.argvCalls).toEqual([ACCESSIBILITY_ARGV, SCREEN_RECORDING_ARGV, AUTOMATION_ARGV])
    const byId = new Map(snapshot.permissions.map((report) => [report.id, report]))
    expect(byId.get('accessibility')?.state).toBe('granted')
    expect(byId.get('automation_apple_events')?.state).toBe('granted')
    expect(byId.get('screen_recording')?.state).toBe('denied')
    for (const id of ['notifications', 'microphone'] as const) {
      const report = byId.get(id)
      expect(report?.state).toBe('unavailable')
      expect(report?.unavailableReason).toBe('capability_unavailable')
    }
  })

  test('the screen-recording preflight maps a true answer to granted (#624)', async () => {
    const runner = scriptedRunner([
      outcome({}), // accessibility
      outcome({ stdout: 'true\n' }), // screen_recording
    ])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const report = await stateFor(service, 'screen_recording')
    expect(report.state).toBe('granted')
  })

  test('the screen-recording preflight maps a false answer to the fail-closed denied state (#624)', async () => {
    // The preflight proves only "not granted": an unanswered prompt and an
    // explicit refusal are indistinguishable to it, so the coarse refused
    // state is reported and the Settings pane remains the repair path.
    const runner = scriptedRunner([
      outcome({}), // accessibility
      outcome({ stdout: 'false' }), // screen_recording
    ])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const report = await stateFor(service, 'screen_recording')
    expect(report.state).toBe('denied')
  })

  test('an unanswerable screen-recording preflight is typed capability_unavailable, never denied (#624)', async () => {
    for (const failure of [
      outcome({ exitCode: 1, stderr: 'execution error: Error: no such bundle' }),
      outcome({ exitCode: null, timedOut: true }),
      outcome({ exitCode: 0, stdout: 'garbage' }),
    ]) {
      const runner = scriptedRunner([
        outcome({}), // accessibility
        failure, // screen_recording
      ])
      const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
      const report = await stateFor(service, 'screen_recording')
      expect(report.state).toBe('unavailable')
      expect(report.unavailableReason).toBe('capability_unavailable')
    }
  })

  test('classifies the assistive-access refusal as denied', async () => {
    const runner = scriptedRunner([
      outcome({
        exitCode: 1,
        stderr: '32:67: execution error: osascript is not allowed assistive access. (-25211)',
      }),
      outcome({}),
    ])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const report = await stateFor(service, 'accessibility')
    expect(report.state).toBe('denied')
  })

  test('maps a probe killed at the deadline to not_determined (prompt pending)', async () => {
    const runner = scriptedRunner([
      outcome({ exitCode: null, timedOut: true }), // accessibility
      outcome({}), // screen_recording (unanswerable, typed unavailable)
      outcome({ exitCode: null, timedOut: true }), // automation_apple_events
    ])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const snapshot = await service.snapshot({ force: true })
    const byId = new Map(snapshot.permissions.map((entry) => [entry.id, entry]))
    expect(byId.get('accessibility')?.state).toBe('not_determined')
    expect(byId.get('automation_apple_events')?.state).toBe('not_determined')
  })

  test('classifies the Apple Events refusal as denied', async () => {
    const runner = scriptedRunner([
      outcome({}), // accessibility
      outcome({}), // screen_recording
      outcome({
        exitCode: 1,
        stderr: 'execution error: Not authorized to send Apple events. (-1743)',
      }), // automation_apple_events
    ])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const report = await stateFor(service, 'automation_apple_events')
    expect(report.state).toBe('denied')
  })

  test('an unrelated probe failure is typed capability_unavailable, never denied', async () => {
    const runner = scriptedRunner([
      outcome({ exitCode: 1, stderr: 'kern.osrundeps failed' }), // accessibility
      outcome({}), // screen_recording
      outcome({ spawnFailed: true, exitCode: null }), // automation_apple_events
    ])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const snapshot = await service.snapshot({ force: true })
    const byId = new Map(snapshot.permissions.map((report) => [report.id, report]))
    expect(byId.get('accessibility')?.state).toBe('unavailable')
    expect(byId.get('accessibility')?.unavailableReason).toBe('capability_unavailable')
    expect(byId.get('automation_apple_events')?.state).toBe('unavailable')
  })

  test('a non-macOS host reports every permission unsupported_platform, probing nothing', async () => {
    const runner = scriptedRunner([])
    const service = createMacPermissionService({ run: runner.run, platform: 'linux' })
    const snapshot = await service.snapshot({ force: true })
    expect(snapshot.hostPlatform).toBe('other')
    expect(runner.argvCalls).toEqual([])
    expect(snapshot.permissions.every((report) => report.state === 'unavailable')).toBe(true)
    expect(
      snapshot.permissions.every((report) => report.unavailableReason === 'unsupported_platform')
    ).toBe(true)
  })

  test('idle snapshots are single-flight; force re-runs the probe set', async () => {
    let calls = 0
    const service = createMacPermissionService({
      run: async () => {
        calls += 1
        return outcome({})
      },
      platform: 'darwin',
    })
    const first = service.snapshot()
    const second = service.snapshot()
    expect(await first).toBe(await second)
    expect(calls).toBe(3) // one per probed permission, not five
    await service.snapshot({ force: true })
    expect(calls).toBe(6)
  })

  test('openSettings opens only the fixed pane registered for a known id', async () => {
    const runner = scriptedRunner([outcome({})])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    const result = await service.openSettings('accessibility')
    expect(runner.argvCalls).toEqual([['/usr/bin/open', SETTINGS_PANES.accessibility]])
    expect(result).toEqual({
      permissionId: 'accessibility',
      settingsUrl: SETTINGS_PANES.accessibility,
    })
    expect(service.settingsUrl('screen_recording')).toBe(SETTINGS_PANES.screen_recording)
  })

  test('openSettings rejects unknown ids and opener failures without opening anything', async () => {
    const runner = scriptedRunner([outcome({ exitCode: 1, stderr: 'No application' })])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    expect(() => service.settingsUrl('terminal_computer_use')).toThrow('unknown permission id')
    await service.openSettings('terminal_computer_use').then(
      () => expect.unreachable(),
      (error: unknown) => expect(String(error)).toContain('unknown permission id')
    )
    await service.openSettings('accessibility').then(
      () => expect.unreachable(),
      (error: unknown) => expect(String(error)).toContain('could not open System Settings')
    )
    expect(runner.argvCalls.length).toBe(1)
  })

  test('openSettings for screen_recording asks macOS for capture access before opening the pane', async () => {
    // The request outcome is irrelevant to the pane: dispatch is the point.
    for (const requestOutcome of [
      outcome({ stdout: 'false' }), // prompt surfaced, not yet answered
      outcome({ exitCode: null, timedOut: true }), // user kept the prompt open
      outcome({ spawnFailed: true, exitCode: null }), // osascript unlaunchable
    ]) {
      const runner = scriptedRunner([requestOutcome, outcome({})])
      const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
      const result = await service.openSettings('screen_recording')
      expect(runner.argvCalls).toEqual([
        SCREEN_RECORDING_REQUEST_ARGV,
        ['/usr/bin/open', SETTINGS_PANES.screen_recording],
      ])
      expect(result).toEqual({
        permissionId: 'screen_recording',
        settingsUrl: SETTINGS_PANES.screen_recording,
      })
    }
  })

  test('only screen_recording dispatches the capture request; other panes open directly', async () => {
    const runner = scriptedRunner([outcome({}), outcome({})])
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin' })
    await service.openSettings('accessibility')
    expect(runner.argvCalls).toEqual([['/usr/bin/open', SETTINGS_PANES.accessibility]])
  })

  test('a non-macOS host never dispatches the capture request', async () => {
    const runner = scriptedRunner([outcome({})])
    const service = createMacPermissionService({ run: runner.run, platform: 'linux' })
    await service.openSettings('screen_recording')
    expect(runner.argvCalls).toEqual([['/usr/bin/open', SETTINGS_PANES.screen_recording]])
  })

  test('every registered permission has a fixed deep link and probes declare a deadline', () => {
    expect(SETTINGS_PANES.accessibility).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
    )
    expect(SETTINGS_PANES.screen_recording).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    )
    expect(SETTINGS_PANES.notifications).toBe(
      'x-apple.systempreferences:com.apple.preference.notifications'
    )
    expect(SETTINGS_PANES.automation_apple_events).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation'
    )
    expect(SETTINGS_PANES.microphone).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
    )
    expect(PROBE_TIMEOUT_MS).toBeGreaterThan(0)
  })

  test('the production runner kills a hung probe at the deadline', async () => {
    // A real `sleep` proves the deadline is enforced end-to-end in this lane.
    const runner = createHostCommandRunner({ timeoutMs: 250 })
    const started = Date.now()
    const hung = await runner(['/bin/sleep', '30'])
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(hung.timedOut).toBe(true)
    const quick = await runner(['/bin/echo', 'ok'])
    expect(quick).toMatchObject({ exitCode: 0, spawnFailed: false })
    expect(quick.stdout.trim()).toBe('ok')
  }, 15_000)

  test('a command that waits for a person can be ended when ADEA quits', async () => {
    // A Linux notice keeps its `notify-send` until it is dismissed, which can be hours later.
    const running = new Set<Readonly<{ kill(): void }>>()
    const runner = createHostCommandRunner({ timeoutMs: 60 * 60_000, running })
    const waiting = [runner(['/bin/sleep', '30']), runner(['/bin/sleep', '30'])]
    expect(running.size).toBe(2)
    const started = Date.now()
    for (const command of running) command.kill()
    const ended = await Promise.all(waiting)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(ended.map(({ exitCode }) => exitCode === 0)).toEqual([false, false])
    await runner(['/bin/echo', 'ok'])
    expect(running.size).toBe(0)
  }, 15_000)
})

describe('desktop shell permission commands', () => {
  test('desktop_permissions_snapshot surfaces the injected service through the bridge', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-permissions-'))
    try {
      const calls: (boolean | undefined)[] = []
      const invoke = createCommandSurface(dataDir, {
        macPermissions: {
          snapshot: async (options) => {
            calls.push(options?.force)
            return {
              hostPlatform: 'macos',
              permissions: macPermissionIds.map((id) => ({
                id,
                state: 'unavailable' as const,
                unavailableReason: 'capability_unavailable' as const,
                probedAt: '2026-01-01T00:00:00.000Z',
              })),
              probedAt: '2026-01-01T00:00:00.000Z',
            }
          },
          openSettings: async () => {
            throw new Error('not expected in this test')
          },
          settingsUrl: () => '',
        },
      })
      const snapshot = await invoke('desktop_permissions_snapshot', {})
      expect(snapshot).toEqual({
        ok: true,
        value: expect.objectContaining({ hostPlatform: 'macos' }),
      })
      expect(calls).toEqual([false])
      await invoke('desktop_permissions_snapshot', { force: true })
      expect(calls).toEqual([false, true])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('desktop_permissions_open_settings resolves through the service; failures degrade', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-permissions-'))
    try {
      const requested: string[] = []
      const invoke = createCommandSurface(dataDir, {
        macPermissions: {
          snapshot: async () => {
            throw new Error('not expected in this test')
          },
          openSettings: async (permissionId) => {
            requested.push(permissionId)
            if (permissionId === 'broken') throw new Error('opener failed')
            return { permissionId: 'accessibility', settingsUrl: 'x-apple.systempreferences:test' }
          },
          settingsUrl: () => 'x-apple.systempreferences:test',
        },
      })
      await expect(
        invoke('desktop_permissions_open_settings', { permissionId: 'accessibility' })
      ).resolves.toEqual({
        ok: true,
        value: { permissionId: 'accessibility', settingsUrl: 'x-apple.systempreferences:test' },
      })
      await expect(
        invoke('desktop_permissions_open_settings', { permissionId: 'broken' })
      ).resolves.toEqual({ ok: false, error: 'opener failed' })
      expect(requested).toEqual(['accessibility', 'broken'])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('the commands are registered on the default surface with production probes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-permissions-'))
    try {
      const invoke = createCommandSurface(dataDir)
      // Production composition probes the real host, so this test never calls
      // snapshot (no consent prompt during test runs); it only proves the
      // default surface wires the service by refusing an unknown id without
      // opening anything. openSettings is async, so its refusal resolves.
      await expect(
        invoke('desktop_permissions_open_settings', { permissionId: 'nope' })
      ).resolves.toEqual({ ok: false, error: 'unknown permission id' })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})

/** In-process TCC answers for the Adea process itself (mac-permissions-native.ts), scripted. */
function fakeNative(patch: Partial<NativeMacPermissions> = {}): NativeMacPermissions & {
  calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    screenCaptureGranted: () => {
      calls.push('screenCaptureGranted')
      return undefined
    },
    requestScreenCapture: () => {
      calls.push('requestScreenCapture')
      return true
    },
    microphoneStatus: () => 'not_determined',
    hasMicrophone: () => true,
    requestMicrophone: async () => {
      calls.push('requestMicrophone')
      return true
    },
    notificationStatus: async () => undefined,
    ...patch,
  }
}

describe('in-process permission answers (the Adea process asks for itself)', () => {
  test('the microphone row reads AVFoundation for this process, never "Cannot check"', async () => {
    const cases: [MicrophoneAuthorization, boolean, Partial<MacPermissionReport>][] = [
      ['authorized', true, { state: 'granted' }],
      ['authorized', false, { state: 'granted', note: 'no_input_device' }],
      ['denied', true, { state: 'denied' }],
      ['restricted', true, { state: 'denied', note: 'restricted' }],
      ['not_determined', true, { state: 'not_determined' }],
    ]
    for (const [status, device, expected] of cases) {
      const native = fakeNative({ microphoneStatus: () => status, hasMicrophone: () => device })
      const service = createMacPermissionService({
        run: scriptedRunner([]).run,
        platform: 'darwin',
        native,
      })
      const report = await stateFor(service, 'microphone')
      expect(report).toMatchObject(expected)
      if (!expected.note) expect(report.note).toBeUndefined()
      expect(report.unavailableReason).toBeUndefined()
    }
  })

  test('a microphone binding that cannot load keeps the typed unavailable row', async () => {
    const service = createMacPermissionService({
      run: scriptedRunner([]).run,
      platform: 'darwin',
      native: fakeNative({ microphoneStatus: () => undefined }),
    })
    expect(await stateFor(service, 'microphone')).toMatchObject({
      state: 'unavailable',
      unavailableReason: 'capability_unavailable',
    })
  })

  test('screen recording: granted to this process is granted, even when the child probe disagrees', async () => {
    const runner = scriptedRunner([outcome({}), outcome({ stdout: 'false' })])
    const service = createMacPermissionService({
      run: runner.run,
      platform: 'darwin',
      native: fakeNative({ screenCaptureGranted: () => true }),
    })
    expect((await stateFor(service, 'screen_recording')).state).toBe('granted')
  })

  test('screen recording granted in TCC but not to the running process says relaunch to apply', async () => {
    const runner = scriptedRunner([outcome({}), outcome({ stdout: 'true' })])
    const service = createMacPermissionService({
      run: runner.run,
      platform: 'darwin',
      native: fakeNative({ screenCaptureGranted: () => false }),
    })
    const report = await stateFor(service, 'screen_recording')
    // Still fail-closed for capture: the consent gate sees denied until the relaunch.
    expect(report).toMatchObject({ state: 'denied', note: 'relaunch_required' })
  })

  test('screen recording not granted anywhere stays a plain denial', async () => {
    const runner = scriptedRunner([outcome({}), outcome({ stdout: 'false' })])
    const service = createMacPermissionService({
      run: runner.run,
      platform: 'darwin',
      native: fakeNative({ screenCaptureGranted: () => false }),
    })
    const report = await stateFor(service, 'screen_recording')
    expect(report.state).toBe('denied')
    expect(report.note).toBeUndefined()
  })

  test('request(microphone) shows the macOS prompt from this process only when never answered', async () => {
    let status: MicrophoneAuthorization = 'not_determined'
    let prompts = 0
    const native = fakeNative({
      microphoneStatus: () => status,
      requestMicrophone: async () => {
        prompts += 1
        status = 'authorized'
        return true
      },
    })
    const service = createMacPermissionService({
      run: scriptedRunner([]).run,
      platform: 'darwin',
      native,
      now: () => '2026-01-01T00:00:00.000Z',
    })
    expect(await service.request('microphone')).toEqual({
      permissionId: 'microphone',
      report: { id: 'microphone', state: 'granted', probedAt: '2026-01-01T00:00:00.000Z' },
    })
    expect(prompts).toBe(1)
    // Answered once: macOS would not ask again, so neither does ADEA.
    status = 'denied'
    expect((await service.request('microphone')).report.state).toBe('denied')
    expect(prompts).toBe(1)
    await expect(service.request('nope')).rejects.toThrow('unknown permission id')
  })

  test('screen recording asks from this process; the JXA request is only the fallback', async () => {
    const runner = scriptedRunner([outcome({})])
    const native = fakeNative()
    const service = createMacPermissionService({ run: runner.run, platform: 'darwin', native })
    await service.openSettings('screen_recording')
    expect(native.calls).toContain('requestScreenCapture')
    expect(runner.argvCalls).toEqual([['/usr/bin/open', SETTINGS_PANES.screen_recording]])

    const fallback = scriptedRunner([outcome({}), outcome({})])
    const unloaded = createMacPermissionService({
      run: fallback.run,
      platform: 'darwin',
      native: fakeNative({ requestScreenCapture: () => undefined }),
    })
    await unloaded.openSettings('screen_recording')
    expect(fallback.argvCalls[0]).toEqual(SCREEN_RECORDING_REQUEST_ARGV)
  })

  test('the notifications row reads UNUserNotificationCenter for this app', async () => {
    const cases: [NotificationAuthorization, MacPermissionReport['state']][] = [
      ['authorized', 'granted'],
      // Quiet delivery to Notification Center still lets notifications through.
      ['provisional', 'granted'],
      ['ephemeral', 'granted'],
      ['denied', 'denied'],
      ['not_determined', 'not_determined'],
    ]
    for (const [status, state] of cases) {
      const service = createMacPermissionService({
        run: scriptedRunner([]).run,
        platform: 'darwin',
        native: fakeNative({ notificationStatus: async () => status }),
      })
      const report = await service.probe('notifications')
      expect(report.state).toBe(state)
      expect(report.unavailableReason).toBeUndefined()
    }
  })

  test('a notification status that cannot be read keeps the typed unavailable row', async () => {
    const runner = scriptedRunner([])
    const service = createMacPermissionService({
      run: runner.run,
      platform: 'darwin',
      native: fakeNative({ notificationStatus: async () => undefined }),
    })
    const report = await service.probe('notifications')
    expect(report).toMatchObject({
      state: 'unavailable',
      unavailableReason: 'capability_unavailable',
    })
    expect(runner.argvCalls).toEqual([])
  })

  test('maps UNAuthorizationStatus values and the settings handler answer', () => {
    expect([0, 1, 2, 3, 4].map((value) => notificationAuthorizationFrom(value))).toEqual([
      'not_determined',
      'denied',
      'authorized',
      'provisional',
      'ephemeral',
    ])
    expect(notificationAuthorizationFrom(9)).toBeUndefined()
    expect(notificationAuthorizationFrom(2n)).toBe('authorized')
    // 0 is still waiting, -1 is an answer with no settings, n + 1 is status n.
    expect(notificationAnswerFrom(0)).toBeNull()
    expect(notificationAnswerFrom(0n)).toBeNull()
    expect(notificationAnswerFrom(-1)).toBeUndefined()
    expect(notificationAnswerFrom(2)).toBe('denied')
    expect(notificationAnswerFrom(3n)).toBe('authorized')
  })

  test.skipIf(process.platform === 'win32')(
    'the compiled settings handler reads authorizationStatus on the calling thread',
    () => {
      const library = compileNotificationSettingsHelper()
      try {
        const helper = library.symbols
        const statusSelector = 0x5e1ec7
        const settingsObject = 0x5e771
        const sent: [number, number][] = []
        // Stands in for objc_msgSend: [settings authorizationStatus] answers denied.
        const send = new JSCallback(
          (receiver: number, selector: number) => {
            sent.push([Number(receiver), Number(selector)])
            return 1
          },
          { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i64 }
        )
        const globalBlockClass = 0xb10c
        const block = helper.adea_settings_block(
          globalBlockClass as unknown as Pointer,
          send.ptr,
          statusSelector as unknown as Pointer
        )
        expect(block).not.toBeNull()
        // A global block: the class, the global flag, then invoke and a 32-byte descriptor.
        expect(read.ptr(block!, 0)).toBe(globalBlockClass)
        expect(read.i32(block!, 8)).toBe(1 << 28)
        const descriptor = read.ptr(block!, 24) as Pointer
        expect(read.u64(descriptor, 8)).toBe(32n)
        const invoke = new CFunction({
          ptr: read.ptr(block!, 16) as Pointer,
          args: [FFIType.ptr, FFIType.ptr],
          returns: FFIType.void,
        })

        helper.adea_settings_reset()
        expect(notificationAnswerFrom(helper.adea_settings_answer())).toBeNull()
        invoke(block, settingsObject as unknown as Pointer)
        expect(sent).toEqual([[settingsObject, statusSelector]])
        expect(notificationAnswerFrom(helper.adea_settings_answer())).toBe('denied')

        helper.adea_settings_reset()
        invoke(block, null)
        expect(notificationAnswerFrom(helper.adea_settings_answer())).toBeUndefined()
        expect(sent).toHaveLength(1)
        send.close()
      } finally {
        library.close()
      }
    }
  )

  // Dec 4: a granted Send test showed nothing. Electrobun 2.0.5 posts through
  // UNUserNotificationCenter and sets no delegate, so macOS hides the banner of every notification
  // the frontmost app posts; the presenter's willPresent answers with banner, list and sound.
  test.skipIf(process.platform === 'win32')(
    'the compiled foreground presenter answers willPresent with banner, list and sound',
    () => {
      const library = compileForegroundPresenter()
      try {
        const answered: [number, number][] = []
        const handlerInvoke = new JSCallback(
          (block: number, options: number | bigint) => {
            answered.push([Number(block), Number(options)])
          },
          { args: [FFIType.ptr, FFIType.u64], returns: FFIType.void }
        )
        // struct Block_layout { void *isa; int flags; int reserved; void *invoke; void *descriptor; }
        const handler = Buffer.alloc(32)
        handler.writeBigUInt64LE(BigInt(handlerInvoke.ptr!), 16)
        const imp = new CFunction({
          ptr: library.symbols.adea_will_present_imp()!,
          // (self, _cmd, center, notification, completionHandler)
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
          returns: FFIType.void,
        })
        imp(0x1 as unknown as Pointer, 0x2 as unknown as Pointer, null, null, ptr(handler))
        expect(answered).toEqual([[Number(ptr(handler)), FOREGROUND_PRESENTATION_OPTIONS]])
        // UNNotificationPresentationOptionSound | Alert | List | Banner.
        expect(FOREGROUND_PRESENTATION_OPTIONS).toBe(0b11110)
        // No handler: nothing to call, and nothing crashes.
        imp(null, null, null, null, null)
        expect(answered).toHaveLength(1)
        handlerInvoke.close()
      } finally {
        library.close()
      }
    }
  )

  test('the presenter hears no click: that native code waits for a run on a Mac', () => {
    const source = readFileSync(
      join(import.meta.dir, '../shell/src/mac-permissions-native.ts'),
      'utf8'
    )
    expect(source).toContain('willPresentNotification')
    expect(source).not.toContain('didReceiveNotificationResponse')
  })

  test('the foreground presenter installs only on macOS', () => {
    expect(installForegroundNotificationPresenter('linux')).toBe(false)
    expect(installForegroundNotificationPresenter('win32')).toBe(false)
  })

  test('maps AVAuthorizationStatus values by name and refuses unknown ones', () => {
    expect([0, 1, 2, 3].map((value) => microphoneAuthorizationFrom(value))).toEqual([
      'not_determined',
      'restricted',
      'denied',
      'authorized',
    ])
    expect(microphoneAuthorizationFrom(7)).toBeUndefined()
    expect(microphoneAuthorizationFrom(3n)).toBe('authorized')
    // Off macOS there is nothing to bind.
    expect(createNativeMacPermissions('linux')).toBeUndefined()
  })
})

describe('desktop shell permission request and relaunch commands', () => {
  test('desktop_permissions_request asks through the service', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-permissions-'))
    try {
      const requested: string[] = []
      const invoke = createCommandSurface(dataDir, {
        macPermissions: {
          ...createMacPermissionService({ run: scriptedRunner([]).run, platform: 'linux' }),
          request: async (permissionId) => {
            requested.push(permissionId)
            return {
              permissionId: 'microphone',
              report: { id: 'microphone', state: 'granted', probedAt: 'now' },
            }
          },
        },
      })
      await expect(
        invoke('desktop_permissions_request', { permissionId: 'microphone' })
      ).resolves.toEqual({
        ok: true,
        value: {
          permissionId: 'microphone',
          report: { id: 'microphone', state: 'granted', probedAt: 'now' },
        },
      })
      expect(requested).toEqual(['microphone'])
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })

  test('desktop_permissions_relaunch answers first, then relaunches; absent, it refuses', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-permissions-'))
    try {
      let relaunched = 0
      const invoke = createCommandSurface(dataDir, {
        relaunchApp: () => {
          relaunched += 1
        },
      })
      expect(await invoke('desktop_permissions_relaunch', {})).toEqual({
        ok: true,
        value: { relaunching: true },
      })
      expect(relaunched).toBe(0)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(relaunched).toBe(1)
      expect(await createCommandSurface(dataDir)('desktop_permissions_relaunch', {})).toEqual({
        ok: false,
        error: 'relaunch_unavailable',
      })
    } finally {
      rmSync(dataDir, { force: true, recursive: true })
    }
  })
})

// Window capture to a chat draft (adea#406): the per-platform picker choice, the opt-in shortcut,
// the macOS Screen Recording gate, and the one-time, workspace-bound handover of the image.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createWindowCaptureHost,
  pngSize,
  WINDOW_CAPTURE_READY_EVENT,
  windowCaptureMethod,
  type GlobalShortcuts,
  type WindowCapturePermission,
  type WindowCaptureRun,
} from '../shell/src/window-capture'
import { createCommandSurface } from '../shell/src/commands'

/** A 2x3 PNG header: signature, IHDR length and type, width, height. */
function png(width = 2, height = 3): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, height)
  return bytes
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function harness(
  options: {
    platform?: string
    env?: Record<string, string>
    permission?: WindowCapturePermission
    picks?: 'window' | 'cancel' | 'timeout' | 'not-png'
    shortcuts?: GlobalShortcuts
  } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-window-capture-'))
  dirs.push(dir)
  const published: { event: string; payload: unknown }[] = []
  const runs: (readonly string[])[] = []
  let workspace: string | undefined = 'ws_1'
  const run: WindowCaptureRun = async (argv) => {
    runs.push(argv)
    const pick = options.picks ?? 'window'
    if (pick === 'timeout') return { exitCode: null, timedOut: true, spawnFailed: false }
    if (pick === 'cancel') return { exitCode: 1, timedOut: false, spawnFailed: false }
    const file =
      argv[0] === '/usr/bin/hyprshot'
        ? join(argv[argv.indexOf('-o') + 1]!, argv[argv.indexOf('-f') + 1]!)
        : argv.at(-1)!
    writeFileSync(file, pick === 'not-png' ? 'hello' : png())
    return { exitCode: 0, timedOut: false, spawnFailed: false }
  }
  const host = createWindowCaptureHost({
    platform: options.platform ?? 'darwin',
    env: options.env ?? {},
    which: (command) => (command === 'hyprshot' ? '/usr/bin/hyprshot' : undefined),
    run,
    tempDir: join(dir, 'tmp'),
    settingsFile: join(dir, 'window-capture.json'),
    screenRecording: async () => options.permission ?? 'granted',
    workspaceId: () => workspace,
    targetWindow: () => 'win1',
    publish: (event, payload) => published.push({ event, payload }),
    ...(options.shortcuts ? { shortcuts: options.shortcuts } : {}),
  })
  return {
    host,
    dir,
    runs,
    published,
    setWorkspace: (value: string | undefined) => {
      workspace = value
    },
  }
}

describe('picker per platform', () => {
  const which = (found: string[]) => (command: string) =>
    found.includes(command) ? `/usr/bin/${command}` : undefined

  test('macOS uses its own interactive window picker', () => {
    expect(windowCaptureMethod({ platform: 'darwin', env: {}, which: which([]) })).toEqual({
      method: 'macos_screencapture',
      executable: '/usr/sbin/screencapture',
    })
  })

  test('Hyprland (Omarchy) uses hyprshot; other Wayland compositors are not guessed at', () => {
    const hyprland = { XDG_SESSION_TYPE: 'wayland', HYPRLAND_INSTANCE_SIGNATURE: 'x' }
    expect(
      windowCaptureMethod({ platform: 'linux', env: hyprland, which: which(['hyprshot']) })
    ).toEqual({ method: 'hyprshot', executable: '/usr/bin/hyprshot' })
    expect(windowCaptureMethod({ platform: 'linux', env: hyprland, which: which([]) })).toEqual({
      unsupported: 'no_picker_tool',
    })
    expect(
      windowCaptureMethod({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
        which: which(['hyprshot', 'import']),
      })
    ).toEqual({ unsupported: 'wayland_compositor' })
  })

  test('X11 uses ImageMagick import; Windows is not supported yet', () => {
    expect(
      windowCaptureMethod({ platform: 'linux', env: { DISPLAY: ':0' }, which: which(['import']) })
    ).toEqual({ method: 'x11_import', executable: '/usr/bin/import' })
    expect(windowCaptureMethod({ platform: 'win32', env: {}, which: which([]) })).toEqual({
      unsupported: 'windows_not_yet',
    })
  })

  test('reads PNG dimensions and refuses anything else', () => {
    expect(pngSize(png(1280, 720))).toEqual({ width: 1280, height: 720 })
    expect(pngSize(new TextEncoder().encode('not a png at all, really not'))).toBeUndefined()
  })
})

describe('capture', () => {
  test('captures the picked window, offers it to the last-used window, and hands it over once', async () => {
    const { host, runs, published, dir } = harness()
    const result = await host.capture()
    expect(result.status).toBe('captured')
    if (result.status !== 'captured') return
    expect(runs[0]!.slice(0, 7)).toEqual([
      '/usr/sbin/screencapture',
      '-i',
      '-W',
      '-o',
      '-x',
      '-t',
      'png',
    ])
    expect(result.metadata).toMatchObject({
      width: 2,
      height: 3,
      method: 'macos_screencapture',
      appName: null,
      windowTitle: null,
      accessibilityStatus: 'unavailable',
    })
    // The event names the capture and the window; it never carries pixels.
    expect(published).toEqual([
      {
        event: WINDOW_CAPTURE_READY_EVENT,
        payload: { captureId: result.captureId, windowId: 'win1' },
      },
    ])
    // The picker's file is gone at once.
    expect(readdirSync(join(dir, 'tmp'))).toEqual([])
    const taken = host.take(result.captureId)
    expect(taken.contentType).toBe('image/png')
    expect(Buffer.from(taken.contentBase64, 'base64')).toEqual(Buffer.from(png()))
    expect(() => host.take(result.captureId)).toThrow('window_capture_unknown')
  })

  test('macOS without Screen Recording captures nothing and never opens the picker', async () => {
    for (const permission of ['denied', 'not_determined', 'unknown'] as const) {
      const { host, runs } = harness({ permission })
      expect(await host.capture()).toEqual({ status: 'permission_denied' })
      expect(runs).toEqual([])
    }
  })

  test('cancel, timeout and a non-image are reported and leave nothing behind', async () => {
    for (const [picks, status] of [
      ['cancel', 'cancelled'],
      ['timeout', 'timeout'],
      ['not-png', 'failed'],
    ] as const) {
      const { host, dir, published } = harness({ picks })
      expect(await host.capture()).toEqual({ status })
      expect(published).toEqual([])
      const tmp = join(dir, 'tmp')
      expect(existsSync(tmp) ? readdirSync(tmp) : []).toEqual([])
    }
  })

  test('an unsupported desktop or no workspace refuses before any picker', async () => {
    const wayland = harness({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } })
    expect(await wayland.host.capture()).toEqual({ status: 'unsupported' })
    expect(wayland.runs).toEqual([])
    const signedOut = harness()
    signedOut.setWorkspace(undefined)
    expect(await signedOut.host.capture()).toEqual({ status: 'no_workspace' })
  })

  test('Hyprland writes through hyprshot into the private folder', async () => {
    const { host, runs } = harness({
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland', HYPRLAND_INSTANCE_SIGNATURE: 'x' },
    })
    expect((await host.capture()).status).toBe('captured')
    expect(runs[0]!.slice(0, 3)).toEqual(['/usr/bin/hyprshot', '-m', 'window'])
  })

  test('a capture is not handed to another workspace, and is dropped there', async () => {
    const { host, setWorkspace } = harness()
    const result = await host.capture()
    if (result.status !== 'captured') throw new Error('not captured')
    setWorkspace('ws_2')
    expect(() => host.take(result.captureId)).toThrow('window_capture_wrong_workspace')
    setWorkspace('ws_1')
    expect(() => host.take(result.captureId)).toThrow('window_capture_unknown')
  })

  test('discard forgets a capture; malformed ids are refused', async () => {
    const { host } = harness()
    const result = await host.capture()
    if (result.status !== 'captured') throw new Error('not captured')
    expect(host.discard(result.captureId)).toBeNull()
    expect(() => host.take(result.captureId)).toThrow('window_capture_unknown')
    expect(() => host.take('../../etc/passwd')).toThrow('window_capture_unknown')
  })
})

describe('the opt-in shortcut', () => {
  function shortcuts(taken: string[] = []) {
    const held = new Map<string, () => void>()
    const api: GlobalShortcuts = {
      register: (accelerator, callback) => {
        if (taken.includes(accelerator)) return false
        held.set(accelerator, callback)
        return true
      },
      unregister: (accelerator) => {
        held.delete(accelerator)
      },
    }
    return { api, held }
  }

  test('is off until the person turns it on, and is released when turned off', async () => {
    const { api, held } = shortcuts()
    const { host } = harness({ shortcuts: api })
    expect((await host.status()).shortcutState).toBe('off')
    expect(held.size).toBe(0)
    const on = await host.setSettings({ enabled: true, shortcut: 'CommandOrControl+Alt+Shift+C' })
    expect(on).toMatchObject({ enabled: true, shortcutState: 'registered', permission: 'granted' })
    expect([...held.keys()]).toEqual(['CommandOrControl+Alt+Shift+C'])
    await host.setSettings({ enabled: false, shortcut: 'CommandOrControl+Alt+Shift+C' })
    expect(held.size).toBe(0)
  })

  test('reports a shortcut another app holds, and refuses shortcuts outside the list', async () => {
    const { api } = shortcuts(['CommandOrControl+Shift+2'])
    const { host } = harness({ shortcuts: api })
    expect(
      (await host.setSettings({ enabled: true, shortcut: 'CommandOrControl+Shift+2' }))
        .shortcutState
    ).toBe('conflict')
    await expect(host.setSettings({ enabled: true, shortcut: 'Alt+F4' })).rejects.toThrow(
      'window_capture_invalid'
    )
  })

  test('the shortcut starts a capture; the choice survives a restart', async () => {
    const { api, held } = shortcuts()
    const first = harness({ shortcuts: api })
    await first.host.setSettings({ enabled: true, shortcut: 'CommandOrControl+Shift+Semicolon' })
    held.get('CommandOrControl+Shift+Semicolon')!()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(first.published.map((entry) => entry.event)).toEqual([WINDOW_CAPTURE_READY_EVENT])
    const restarted = createWindowCaptureHost({
      platform: 'darwin',
      env: {},
      which: () => undefined,
      run: async () => ({ exitCode: 1, timedOut: false, spawnFailed: false }),
      tempDir: join(first.dir, 'tmp'),
      settingsFile: join(first.dir, 'window-capture.json'),
      workspaceId: () => 'ws_1',
      targetWindow: () => 'main',
      publish: () => undefined,
      shortcuts: api,
    })
    expect(await restarted.status()).toMatchObject({
      enabled: true,
      shortcut: 'CommandOrControl+Shift+Semicolon',
      shortcutState: 'registered',
    })
  })

  test('without a shortcut API the setting says it is unavailable', async () => {
    const { host } = harness()
    expect(
      (await host.setSettings({ enabled: true, shortcut: 'CommandOrControl+Shift+2' }))
        .shortcutState
    ).toBe('unavailable')
  })
})

describe('shell commands', () => {
  test('answer unavailable without the hosts, and route to them when present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-window-commands-'))
    dirs.push(dir)
    const bare = createCommandSurface(dir, {})
    expect(
      await bare('desktop_window_open', { kind: 'project', projectId: 'p', title: 'P' })
    ).toEqual({
      ok: false,
      error: 'app_window_unavailable',
    })
    const status = await bare('desktop_window_capture_status')
    expect(status).toMatchObject({ ok: true, value: { supported: false, enabled: false } })
    expect(await bare('desktop_window_capture_start')).toEqual({
      ok: false,
      error: 'window_capture_unavailable',
    })

    const { host } = harness()
    const opened: unknown[] = []
    const invoke = createCommandSurface(dir, {
      windowCapture: host,
      appWindows: {
        open: (target) => {
          opened.push(target)
          return { windowId: 'win1', reused: false }
        },
      },
    })
    expect(
      await invoke('desktop_window_open', { kind: 'project', projectId: 'p', title: 'P' })
    ).toEqual({
      ok: true,
      value: { windowId: 'win1', reused: false },
    })
    const captured = await invoke('desktop_window_capture_start')
    if (!captured.ok) throw new Error('capture command failed')
    const captureId = (captured.value as { captureId: string }).captureId
    const taken = await invoke('desktop_window_capture_take', { captureId })
    expect(taken).toMatchObject({ ok: true, value: { contentType: 'image/png' } })
    expect(await invoke('desktop_window_capture_discard', { captureId })).toEqual({
      ok: true,
      value: null,
    })
  })
})

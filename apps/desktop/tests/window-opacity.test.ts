// Appearance › Window Opacity, the shell half: the stored pick, Omarchy's own choice, and the
// Hyprland commands that fade the window. Nothing touches a real desktop: Omarchy is a throwaway
// folder and `hyprctl` is scripted.
import { describe, expect, spyOn, test } from 'bun:test'
import { createWindowOptions } from '@adea-ai/app-framework/window-options'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import * as flatpakHost from '../shell/src/flatpak-host'
import {
  createHyprlandOpacityApplier,
  createWindowOpacityHost,
  effectiveWindowOpacity,
  glassLevel,
  readOmarchyWindowOpacity,
  readWindowOpacityChoice,
  readWindowGlass,
  readWindowTransparency,
  transparentLevel,
  WINDOW_OPACITY_CHANGED_EVENT,
  WINDOW_OPACITY_LEVELS,
  type WindowOpacityLevel,
} from '../shell/src/window-opacity'
import {
  nativeProfileMode,
  nativeWindowProfileOptions,
} from '../shell/src/native-profile-isolation'

const scratch = () => mkdtempSync(join(tmpdir(), 'adea-window-opacity-'))

function preferencesFile(body: unknown): string {
  const file = join(scratch(), 'preferences.json')
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
  return file
}

/** A home with an Omarchy that has the Window Opacity command, at `mode`. */
function omarchyHome(mode: 'opaque' | 'transparent' | 'glassy'): {
  home: string
  env: NodeJS.ProcessEnv
} {
  const home = scratch()
  const omarchy = join(home, 'omarchy-install')
  mkdirSync(join(omarchy, 'bin'), { recursive: true })
  const command = join(omarchy, 'bin', 'omarchy-hyprland-window-transparency')
  writeFileSync(command, '#!/bin/sh\n')
  chmodSync(command, 0o755)
  const toggles = join(home, '.local', 'state', 'omarchy', 'toggles', 'hypr')
  mkdirSync(toggles, { recursive: true })
  if (mode !== 'transparent') writeFileSync(join(toggles, `window-${mode}.lua`), '-- toggle\n')
  return { home, env: { OMARCHY_PATH: omarchy, PATH: '' } }
}

describe('window opacity levels', () => {
  test('are Omarchy’s own values', () => {
    expect(WINDOW_OPACITY_LEVELS.opaque).toEqual({ active: 1, inactive: 1, blur: false })
    expect(WINDOW_OPACITY_LEVELS.transparent).toEqual({
      active: 0.985,
      inactive: 0.96,
      blur: false,
    })
    expect(WINDOW_OPACITY_LEVELS.glassy).toEqual({ active: 0.75, inactive: 0.75, blur: true })
  })

  test('an explicit pick wins over the desktop; following without one is Opaque', () => {
    expect(effectiveWindowOpacity('system', 'glassy')).toBe('glassy')
    expect(effectiveWindowOpacity('opaque', 'glassy')).toBe('opaque')
    expect(effectiveWindowOpacity('transparent', null)).toBe('transparent')
    expect(effectiveWindowOpacity('system', null)).toBe('opaque')
  })
})

describe('stored pick', () => {
  test('reads `windowOpacity` from the preferences file', () => {
    expect(readWindowOpacityChoice(preferencesFile({ windowOpacity: 'glassy' }))).toBe('glassy')
    expect(readWindowOpacityChoice(preferencesFile({ windowOpacity: 'opaque' }))).toBe('opaque')
  })

  test('anything missing, unknown or unreadable follows the desktop', () => {
    expect(readWindowOpacityChoice(preferencesFile({}))).toBe('system')
    expect(readWindowOpacityChoice(preferencesFile({ windowOpacity: 'frosted' }))).toBe('system')
    expect(readWindowOpacityChoice(preferencesFile({ windowSurface: 'frosted' }))).toBe('system')
    expect(readWindowOpacityChoice(preferencesFile('not json at all'))).toBe('system')
    expect(readWindowOpacityChoice(join(scratch(), 'absent.json'))).toBe('system')
  })
})

describe('Omarchy window opacity', () => {
  test('reads the toggles the way omarchy-hyprland-window-transparency does', () => {
    for (const mode of ['opaque', 'transparent', 'glassy'] as const) {
      const { home, env } = omarchyHome(mode)
      expect(readOmarchyWindowOpacity(env, home)).toBe(mode)
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('an Omarchy without the command, or no Omarchy, keeps no choice', () => {
    const home = scratch()
    const systemOmarchy = join(home, 'system-omarchy')
    const originalFromHost = flatpakHost.fromHost
    // Redirect only the real system install probe; the fixture's files still use real fs.
    const hostPath = spyOn(flatpakHost, 'fromHost').mockImplementation((path) =>
      path === '/usr/share/omarchy' ? systemOmarchy : originalFromHost(path)
    )
    const toggles = join(home, '.local', 'state', 'omarchy', 'toggles', 'hypr')
    const oldOmarchy = join(home, 'old-omarchy')
    try {
      // Neither a per-home nor a system Omarchy exists.
      expect(readOmarchyWindowOpacity({ PATH: '' }, home)).toBe(null)
      // An older Omarchy may have toggles but no opacity command.
      mkdirSync(toggles, { recursive: true })
      mkdirSync(join(oldOmarchy, 'bin'), { recursive: true })
      writeFileSync(join(toggles, 'window-glassy.lua'), '-- toggle\n')
      expect(readOmarchyWindowOpacity({ PATH: '', OMARCHY_PATH: oldOmarchy }, home)).toBe(null)
      // The same fallback must still recognize an installation which has the command.
      mkdirSync(join(systemOmarchy, 'bin'), { recursive: true })
      const command = join(systemOmarchy, 'bin', 'omarchy-hyprland-window-transparency')
      writeFileSync(command, '#!/bin/sh\n')
      chmodSync(command, 0o755)
      expect(readOmarchyWindowOpacity({ PATH: '', OMARCHY_PATH: oldOmarchy }, home)).toBe('glassy')
    } finally {
      hostPath.mockRestore()
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('opaque wins when both toggles are present, as in Omarchy', () => {
    const { home, env } = omarchyHome('glassy')
    writeFileSync(
      join(home, '.local', 'state', 'omarchy', 'toggles', 'hypr', 'window-opaque.lua'),
      ''
    )
    expect(readOmarchyWindowOpacity(env, home)).toBe('opaque')
  })
})

type Call = readonly string[]

function scriptedHyprctl(
  clients: unknown,
  options: { refuseLua?: boolean } = {}
): {
  calls: Call[]
  exec: (command: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>
} {
  const calls: Call[] = []
  return {
    calls,
    exec: async (command, args) => {
      calls.push([command, ...args])
      if (args[0] === 'clients') return { code: 0, stdout: JSON.stringify(clients) }
      if (args[0] === 'dispatch' && args[1]?.startsWith('hl.') && options.refuseLua)
        return { code: 7, stdout: "')' expected near 'address'" }
      return { code: 0, stdout: 'ok' }
    },
  }
}

describe('Hyprland applier', () => {
  const clients = [
    { address: '0x55e36703de20', pid: 4242, class: 'Adea' },
    { address: '0x1111', pid: 99, class: 'foot' },
  ]

  test('sets opacity, inactive opacity and blur on this process’s windows only', async () => {
    const hyprctl = scriptedHyprctl(clients)
    const applier = createHyprlandOpacityApplier({ pids: [4242], env: {}, exec: hyprctl.exec })
    await applier.apply(WINDOW_OPACITY_LEVELS.transparent)
    const dispatched = hyprctl.calls.filter((call) => call[1] === 'dispatch').map((call) => call[2])
    expect(dispatched).toEqual([
      'hl.dsp.window.set_prop({ window = "address:0x55e36703de20", prop = "opacity", value = "0.985" })',
      'hl.dsp.window.set_prop({ window = "address:0x55e36703de20", prop = "opacity_inactive", value = "0.96" })',
      'hl.dsp.window.set_prop({ window = "address:0x55e36703de20", prop = "no_blur", value = "true" })',
    ])
  })

  test('Glassy lets Hyprland blur behind the window', async () => {
    const hyprctl = scriptedHyprctl(clients)
    const applier = createHyprlandOpacityApplier({ pids: [4242], env: {}, exec: hyprctl.exec })
    await applier.apply(WINDOW_OPACITY_LEVELS.glassy)
    expect(hyprctl.calls.at(-1)?.[2]).toContain('prop = "no_blur", value = "false"')
    expect(hyprctl.calls.at(-3)?.[2]).toContain('prop = "opacity", value = "0.75"')
  })

  test('falls back to the setprop dispatcher on a Hyprland without the Lua API', async () => {
    const hyprctl = scriptedHyprctl(clients, { refuseLua: true })
    const applier = createHyprlandOpacityApplier({ pids: [4242], env: {}, exec: hyprctl.exec })
    await applier.apply(WINDOW_OPACITY_LEVELS.glassy)
    const legacy = hyprctl.calls
      .filter((call) => call[2] === 'setprop')
      .map((call) => call.slice(3))
    expect(legacy).toEqual([
      ['address:0x55e36703de20', 'alpha', '0.75'],
      ['address:0x55e36703de20', 'alphainactive', '0.75'],
      ['address:0x55e36703de20', 'noblur', '0'],
    ])
  })

  test('ignores malformed client entries', async () => {
    const hyprctl = scriptedHyprctl([{ address: 'address; rm -rf', pid: 4242 }, null, 'x'])
    const applier = createHyprlandOpacityApplier({ pids: [4242], env: {}, exec: hyprctl.exec })
    await applier.apply(WINDOW_OPACITY_LEVELS.glassy)
    expect(hyprctl.calls.filter((call) => call[1] === 'dispatch')).toEqual([])
  })
})

function recordingApplier() {
  const levels: WindowOpacityLevel[] = []
  return {
    levels,
    applier: { apply: async (level: WindowOpacityLevel) => void levels.push(level) },
  }
}

describe('window opacity host', () => {
  test('follows the desktop until a pick is stored, then the pick wins', async () => {
    const file = preferencesFile({})
    let system: 'opaque' | 'transparent' | 'glassy' | null = 'glassy'
    const published: unknown[] = []
    const { levels, applier } = recordingApplier()
    const host = createWindowOpacityHost({
      platform: 'linux',
      env: {},
      home: scratch(),
      preferencesFile: file,
      applier,
      readSystem: () => system,
      publish: (event, payload) => published.push([event, payload]),
    })
    expect(await host.snapshot()).toEqual({
      choice: 'system',
      system: 'glassy',
      systemSource: 'omarchy',
      effective: 'glassy',
      transparency: 0.985,
      glass: 0.75,
      available: true,
      layers: false,
      focused: true,
    })
    expect(levels).toEqual([WINDOW_OPACITY_LEVELS.glassy])

    writeFileSync(file, JSON.stringify({ windowOpacity: 'opaque' }))
    expect((await host.refresh()).effective).toBe('opaque')
    expect(levels.at(-1)).toEqual(WINDOW_OPACITY_LEVELS.opaque)
    expect(published).toEqual([
      [WINDOW_OPACITY_CHANGED_EVENT, expect.objectContaining({ choice: 'opaque' })],
    ])

    // The desktop changing under an explicit pick leaves the window as it is.
    system = 'transparent'
    const before = levels.length
    expect((await host.refresh()).effective).toBe('opaque')
    expect(levels.length).toBe(before)
    host.dispose()
  })

  test('reports layers when the helper layers the page (macOS)', async () => {
    const file = preferencesFile({ windowOpacity: 'transparent' })
    const { levels, applier } = recordingApplier()
    const host = createWindowOpacityHost({
      platform: 'darwin',
      env: {},
      home: scratch(),
      preferencesFile: file,
      applier: { ...applier, layers: true },
      publish: () => undefined,
    })
    expect(await host.snapshot()).toEqual(
      expect.objectContaining({ effective: 'transparent', available: true, layers: true })
    )
    expect(levels).toEqual([WINDOW_OPACITY_LEVELS.transparent])
    host.dispose()
  })

  test("tells a layered page about the window's focus, and only a layered one", async () => {
    for (const layers of [true, false]) {
      const published: unknown[] = []
      const { applier } = recordingApplier()
      const host = createWindowOpacityHost({
        platform: 'darwin',
        env: {},
        home: scratch(),
        preferencesFile: preferencesFile({ windowOpacity: 'transparent' }),
        applier: { ...applier, layers },
        publish: (event, payload) => published.push([event, payload]),
      })
      await host.snapshot()
      host.setFocused(false)
      host.setFocused(false)
      expect(published).toEqual(
        layers ? [[WINDOW_OPACITY_CHANGED_EVENT, expect.objectContaining({ focused: false })]] : []
      )
      expect((await host.snapshot()).focused).toBe(!layers)
      host.dispose()
    }
  })

  test('a change that took a moment to apply is reported as things stand by then', async () => {
    const file = preferencesFile({ windowOpacity: 'transparent' })
    const published: { transparency: number; focused: boolean }[] = []
    let gate = Promise.resolve()
    const host = createWindowOpacityHost({
      platform: 'darwin',
      env: {},
      home: scratch(),
      preferencesFile: file,
      applier: { apply: () => gate, layers: true },
      publish: (_event, payload) => published.push(payload as (typeof published)[number]),
    })
    await host.snapshot()
    let open!: () => void
    gate = new Promise((resolve) => (open = resolve))
    const save = (windowTransparency: number) => {
      writeFileSync(file, JSON.stringify({ windowOpacity: 'transparent', windowTransparency }))
      return host.refresh()
    }
    const first = save(0.9)
    host.setFocused(false)
    const second = save(0.8)
    open()
    await Promise.all([first, second])
    // The page keeps the last report it heard, and never hears an older strength after a newer one.
    expect(published.at(-1)).toMatchObject({ transparency: 0.8, focused: false })
    expect(published.slice(1).every((report) => !report.focused)).toBe(true)
    expect(published.slice(1).some((report) => report.transparency === 0.9)).toBe(false)
    host.dispose()
  })

  test("fades Transparent at the slider's strength, Omarchy's step below when unfocused", async () => {
    const file = preferencesFile({ windowOpacity: 'transparent' })
    const published: unknown[] = []
    const { levels, applier } = recordingApplier()
    const host = createWindowOpacityHost({
      platform: 'linux',
      env: {},
      home: scratch(),
      preferencesFile: file,
      applier,
      readSystem: () => null,
      publish: (event, payload) => published.push([event, payload]),
    })
    expect((await host.snapshot()).transparency).toBe(0.985)
    expect(levels).toEqual([WINDOW_OPACITY_LEVELS.transparent])

    writeFileSync(file, JSON.stringify({ windowOpacity: 'transparent', windowTransparency: 0.8 }))
    expect((await host.refresh()).transparency).toBe(0.8)
    expect(levels.at(-1)).toEqual({ active: 0.8, inactive: 0.775, blur: false })
    expect(published).toEqual([
      [WINDOW_OPACITY_CHANGED_EVENT, expect.objectContaining({ transparency: 0.8 })],
    ])

    // The strength is Transparent's alone: Glassy keeps Omarchy's 0.75.
    writeFileSync(file, JSON.stringify({ windowOpacity: 'glassy', windowTransparency: 0.8 }))
    await host.refresh()
    expect(levels.at(-1)).toEqual(WINDOW_OPACITY_LEVELS.glassy)
    host.dispose()
  })

  test('fades Glass at its own strength over the blur, focused and unfocused alike', async () => {
    const file = preferencesFile({ windowOpacity: 'glassy', windowGlass: 0.6 })
    const { levels, applier } = recordingApplier()
    const host = createWindowOpacityHost({
      platform: 'linux',
      env: {},
      home: scratch(),
      preferencesFile: file,
      applier,
      readSystem: () => null,
      publish: () => undefined,
    })
    expect((await host.snapshot()).glass).toBe(0.6)
    expect(levels).toEqual([{ active: 0.6, inactive: 0.6, blur: true }])
    expect(readWindowGlass(preferencesFile({ windowGlass: 0.1 }))).toBeNull()
    expect(glassLevel(null)).toEqual(WINDOW_OPACITY_LEVELS.glassy)
    host.dispose()
  })

  test('reads the Transparent strength, ignoring values off the slider', () => {
    expect(readWindowTransparency(preferencesFile({ windowTransparency: 0.9 }))).toBe(0.9)
    expect(readWindowTransparency(preferencesFile({}))).toBeNull()
    expect(readWindowTransparency(preferencesFile({ windowTransparency: 0.2 }))).toBeNull()
    expect(readWindowTransparency(preferencesFile({ windowTransparency: '0.9' }))).toBeNull()
    expect(transparentLevel(null)).toEqual(WINDOW_OPACITY_LEVELS.transparent)
    expect(transparentLevel(0.5)).toEqual({ active: 0.5, inactive: 0.475, blur: false })
  })

  test('is not offered where nothing can fade the window', async () => {
    const host = createWindowOpacityHost({
      platform: 'linux',
      env: {},
      home: scratch(),
      preferencesFile: preferencesFile({ windowOpacity: 'glassy' }),
      readSystem: () => null,
      publish: () => undefined,
    })
    expect(await host.snapshot()).toMatchObject({ available: false, effective: 'glassy' })
    host.dispose()
  })

  test('leaves a never-faded macOS or Windows window alone while it stays opaque', async () => {
    const { levels, applier } = recordingApplier()
    const host = createWindowOpacityHost({
      platform: 'darwin',
      env: {},
      home: scratch(),
      preferencesFile: preferencesFile({}),
      applier,
      publish: () => undefined,
    })
    expect((await host.snapshot()).effective).toBe('opaque')
    expect(levels).toEqual([])
    host.dispose()
  })

  // adea#404 P5: a pop-out opened after the pick must be faded too. The helpers reach only the
  // windows present when they run, and the host does not re-send a level it already applied.
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    test(`gives a window opened after the pick the current level (${platform})`, async () => {
      const windows: Record<string, WindowOpacityLevel | undefined> = { main: undefined }
      const host = createWindowOpacityHost({
        platform,
        env: {},
        home: scratch(),
        preferencesFile: preferencesFile({ windowOpacity: 'transparent' }),
        readSystem: () => null,
        applier: {
          layers: platform !== 'linux',
          apply: async (level) => {
            for (const id of Object.keys(windows)) windows[id] = level
          },
        },
        publish: () => undefined,
      })
      await host.snapshot()
      expect(windows.main).toEqual(WINDOW_OPACITY_LEVELS.transparent)

      windows.popout = undefined
      // The same pick again is deduplicated: this alone leaves the new window as it opened.
      await host.refresh()
      expect(windows.popout).toBeUndefined()
      await host.windowOpened()
      expect(windows.popout).toEqual(WINDOW_OPACITY_LEVELS.transparent)
      expect(windows.main).toEqual(WINDOW_OPACITY_LEVELS.transparent)
      host.dispose()
    })
  }

  test('leaves a new macOS or Windows window alone while nothing was ever faded', async () => {
    const { levels, applier } = recordingApplier()
    const host = createWindowOpacityHost({
      platform: 'darwin',
      env: {},
      home: scratch(),
      preferencesFile: preferencesFile({}),
      applier,
      publish: () => undefined,
    })
    await host.windowOpened()
    expect(levels).toEqual([])
    host.dispose()
  })

  test('the shell gives each pop-out window the current level when it is constructed', () => {
    const source = readFileSync(join(import.meta.dir, '../shell/src/bun/index.ts'), 'utf8')
    const popOut = source.slice(source.indexOf('const appWindows = createAppWindows('))
    const construct = popOut.slice(0, popOut.indexOf('return {'))
    expect(construct).toContain('windowOpacity.windowOpened()')
  })

  test('passes the window focus to the helper', () => {
    const focus: boolean[] = []
    const host = createWindowOpacityHost({
      platform: 'win32',
      env: {},
      home: scratch(),
      preferencesFile: preferencesFile({}),
      applier: { apply: async () => undefined, setFocused: (focused) => focus.push(focused) },
      publish: () => undefined,
    })
    host.setFocused(false)
    host.setFocused(true)
    expect(focus).toEqual([false, true])
    host.dispose()
  })
})

describe('native window options', () => {
  test('shared window options preserve the native acceptance profile and chrome', () => {
    const mode = nativeProfileMode({
      environment: {
        ADEA_INSTALLED_ACCEPTANCE_PROFILE_ID: '123e4567-e89b-42d3-a456-426614174000',
      },
      platform: 'darwin',
      darwinRelease: '23.0.0',
    })
    const options = {
      ...createWindowOptions({
        title: 'Adea',
        url: 'http://127.0.0.1:4789/',
        platform: 'darwin',
      }),
      ...nativeWindowProfileOptions(mode),
    }
    // The window is created opaque: Window Opacity fades it afterwards, as a whole.
    expect(options).toMatchObject({ renderer: 'native' })
    expect((options as { transparent?: boolean }).transparent ?? false).toBe(false)
    expect(mode?.partition).toContain('persist:adea-acceptance-')
  })
})

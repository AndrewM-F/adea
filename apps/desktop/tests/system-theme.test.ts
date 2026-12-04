// Following the system theme, the shell side: what the shell reads from an Omarchy theme
// folder and the GNOME colour-scheme key, and that a theme switch on the desktop is published.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  NO_SYSTEM_THEME,
  SYSTEM_THEME_CHANGED_EVENT,
  appearanceFromColorScheme,
  colorSchemeMonitor,
  dconfUserDir,
  createSystemThemeHost,
  modeFromColorsToml,
  omarchyCurrentDirs,
  paletteFromAlacrittyToml,
  paletteFromColorsToml,
  readOmarchyTheme,
  type SystemThemeSnapshot,
} from '../shell/src/system-theme'

const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { force: true, recursive: true })
})

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-system-theme-'))
  created.push(dir)
  return dir
}

const ANSI = [
  '#45475a',
  '#f38ba8',
  '#a6e3a1',
  '#f9e2af',
  '#89b4fa',
  '#f5c2e7',
  '#94e2d5',
  '#bac2de',
  '#585b70',
  '#f38ba8',
  '#a6e3a1',
  '#f9e2af',
  '#89b4fa',
  '#f5c2e7',
  '#94e2d5',
  '#a6adc8',
]

const COLORS_TOML = [
  'accent = "#89b4fa"',
  'cursor = "#f5e0dc"',
  'foreground = "#cdd6f4"',
  'background = "#1e1e2e"',
  'selection_foreground = "#1e1e2e"',
  'selection_background = "#f5e0dc"',
  ...ANSI.map((color, index) => `color${index} = "${color}"`),
].join('\n')

// Omarchy 4.x's colors.toml for Catppuccin, as it ships in /usr/share/omarchy/themes/catppuccin.
const OMARCHY_COLORS_TOML = `mode = "dark"

accent = "#89b4fa"
selection = "#45475a"
muted = "#585b70"

background = "#1e1e2e"
dark_background = "#161622"
foreground = "#cdd6f4"
bright_foreground = "#cdd6f4"

red = "#f38ba8"
yellow = "#f9e2af"
orange = "#f6b6ab"
green = "#a6e3a1"
cyan = "#94e2d5"
blue = "#89b4fa"
magenta = "#f5c2e7"

bright_red = "#f38ba8"
bright_yellow = "#f9e2af"
bright_green = "#a6e3a1"
bright_cyan = "#94e2d5"
bright_blue = "#89b4fa"
bright_magenta = "#f5c2e7"
`

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const ALACRITTY_TOML = `
[colors.primary]
background = '0x1a1b26'
foreground = '#A9B1D6'

[colors.cursor]
cursor = '#c0caf5'

[colors.normal]
${NAMES.map((name, index) => `${name} = '${ANSI[index]}'`).join('\n')}

[colors.bright]
${NAMES.map((name, index) => `${name} = "${ANSI[index + 8]}" # bright`).join('\n')}
`

/**
 * An Omarchy 4.x install: `~/.local/state/omarchy/current/theme` is a generated folder, swapped in
 * whole on a switch the way omarchy-theme-set does it, with the name in `theme.name`.
 */
function omarchy(root: string, name: string, files: Record<string, string>): string {
  const current = join(root, '.local', 'state', 'omarchy', 'current')
  const next = join(current, 'next-theme')
  mkdirSync(next, { recursive: true })
  for (const [file, body] of Object.entries(files)) writeFileSync(join(next, file), body)
  rmSync(join(current, 'theme'), { force: true, recursive: true })
  renameSync(next, join(current, 'theme'))
  writeFileSync(join(current, 'theme.generation'), `${Date.now()}\n`)
  writeFileSync(join(current, 'theme.name'), `${name}\n`)
  return current
}

/** An older install: `~/.config/omarchy/current/theme` linked to the theme's own folder. */
function legacyOmarchy(root: string, name: string, files: Record<string, string>): string {
  const themes = join(root, '.local', 'share', 'omarchy', 'themes')
  mkdirSync(join(themes, name), { recursive: true })
  for (const [file, body] of Object.entries(files)) writeFileSync(join(themes, name, file), body)
  const current = join(root, '.config', 'omarchy', 'current')
  mkdirSync(current, { recursive: true })
  symlinkSync(join(themes, name), join(current, 'theme'))
  return current
}

describe('palette files', () => {
  test('reads Omarchy colors.toml', () => {
    expect(paletteFromColorsToml(COLORS_TOML)).toEqual({
      background: '#1e1e2e',
      foreground: '#cdd6f4',
      accent: '#89b4fa',
      cursor: '#f5e0dc',
      selection: '#f5e0dc',
      ansi: ANSI,
    })
  })

  test('reads Omarchy 4.x named colours, laid out like its alacritty.toml', () => {
    const palette = paletteFromColorsToml(OMARCHY_COLORS_TOML)
    expect(palette?.background).toBe('#1e1e2e')
    expect(palette?.accent).toBe('#89b4fa')
    expect(palette?.selection).toBe('#45475a')
    expect(palette?.ansi).toEqual([
      '#1e1e2e',
      '#f38ba8',
      '#a6e3a1',
      '#f9e2af',
      '#89b4fa',
      '#f5c2e7',
      '#94e2d5',
      '#cdd6f4',
      '#585b70',
      '#f38ba8',
      '#a6e3a1',
      '#f9e2af',
      '#89b4fa',
      '#f5c2e7',
      '#94e2d5',
      '#cdd6f4',
    ])
    expect(modeFromColorsToml(OMARCHY_COLORS_TOML)).toBe('dark')
    expect(modeFromColorsToml('theme_type = "light"')).toBe('light')
  })

  test('reads an Alacritty theme, with 0x and upper-case hex', () => {
    const palette = paletteFromAlacrittyToml(ALACRITTY_TOML)
    expect(palette?.background).toBe('#1a1b26')
    expect(palette?.foreground).toBe('#a9b1d6')
    expect(palette?.cursor).toBe('#c0caf5')
    expect(palette?.ansi).toEqual(ANSI)
  })

  test('a file missing a colour is not a palette', () => {
    expect(paletteFromColorsToml(COLORS_TOML.replace(/color15 = .*/, ''))).toBeNull()
    expect(paletteFromAlacrittyToml('[colors.primary]\nbackground = "#000000"')).toBeNull()
  })

  test('reads the GNOME colour-scheme key', () => {
    expect(appearanceFromColorScheme("'prefer-dark'\n")).toBe('dark')
    expect(appearanceFromColorScheme("'prefer-light'")).toBe('light')
    expect(appearanceFromColorScheme("'default'")).toBeNull()
  })
})

describe('the Omarchy theme', () => {
  test('4.x: names the theme from theme.name, takes colors.toml and alacritty.toml', () => {
    const root = home()
    const current = omarchy(root, 'catppuccin', {
      'colors.toml': OMARCHY_COLORS_TOML,
      'alacritty.toml': ALACRITTY_TOML,
    })
    const theme = readOmarchyTheme(current)
    expect(theme?.source).toBe('omarchy')
    expect(theme?.name).toBe('catppuccin')
    expect(theme?.appearance).toBe('dark')
    // Canvas and accent from colors.toml, the terminal ramp from alacritty.toml.
    expect(theme?.palette?.background).toBe('#1e1e2e')
    expect(theme?.palette?.accent).toBe('#89b4fa')
    expect(theme?.palette?.ansi).toEqual(ANSI)
  })

  test("colors.toml's mode wins over the canvas", () => {
    const root = home()
    const light = OMARCHY_COLORS_TOML.replace('mode = "dark"', 'mode = "light"')
    expect(readOmarchyTheme(omarchy(root, 'white', { 'colors.toml': light }))?.appearance).toBe(
      'light'
    )
  })

  test('an older linked theme: name from the link, light from light.mode', () => {
    const root = home()
    const current = legacyOmarchy(root, 'rose-pine', {
      'alacritty.toml': ALACRITTY_TOML,
      'light.mode': '',
    })
    const theme = readOmarchyTheme(current)
    expect(theme?.name).toBe('rose-pine')
    expect(theme?.appearance).toBe('light')
    expect(theme?.palette?.background).toBe('#1a1b26')
  })

  test('theme.name is read case-insensitively', () => {
    const root = home()
    const current = omarchy(root, 'Tokyo-Night', {})
    expect(readOmarchyTheme(current)?.name).toBe('tokyo-night')
  })

  test('no Omarchy folder is no Omarchy theme', () => {
    expect(readOmarchyTheme(join(home(), 'missing'))).toBeNull()
  })

  test('looks in the state home first, then the config home, each following XDG when absolute', () => {
    expect(
      omarchyCurrentDirs({ XDG_STATE_HOME: '/x/state', XDG_CONFIG_HOME: '/x/cfg' }, '/h')
    ).toEqual(['/x/state/omarchy/current', '/x/cfg/omarchy/current'])
    expect(omarchyCurrentDirs({ XDG_STATE_HOME: 'rel' }, '/h')).toEqual([
      '/h/.local/state/omarchy/current',
      '/h/.config/omarchy/current',
    ])
  })
})

describe('the host', () => {
  test('answers none off Linux', async () => {
    const host = createSystemThemeHost({
      platform: 'darwin',
      env: {},
      home: home(),
      publish: () => undefined,
    })
    expect(await host.snapshot()).toEqual(NO_SYSTEM_THEME)
  })

  test('falls back to the GNOME key without Omarchy', async () => {
    const host = createSystemThemeHost({
      platform: 'linux',
      env: {},
      home: home(),
      publish: () => undefined,
      readColorScheme: async () => "'prefer-light'",
      monitorColorScheme: () => undefined,
    })
    expect(await host.snapshot()).toEqual({
      source: 'freedesktop',
      name: null,
      appearance: 'light',
      palette: null,
    })
    host.dispose()
  })

  test('publishes a theme switch on the desktop', async () => {
    const root = home()
    omarchy(root, 'catppuccin', { 'colors.toml': OMARCHY_COLORS_TOML })
    const published: SystemThemeSnapshot[] = []
    const host = createSystemThemeHost({
      platform: 'linux',
      env: {},
      home: root,
      publish: (event, payload) => {
        expect(event).toBe(SYSTEM_THEME_CHANGED_EVENT)
        published.push(payload)
      },
      readColorScheme: async () => undefined,
      monitorColorScheme: () => undefined,
      debounceMs: 10,
    })
    expect((await host.snapshot()).name).toBe('catppuccin')
    omarchy(root, 'catppuccin-latte', {
      'colors.toml': OMARCHY_COLORS_TOML.replace('mode = "dark"', 'mode = "light"'),
    })
    const deadline = Date.now() + 3000
    while (published.length === 0 && Date.now() < deadline) await Bun.sleep(20)
    host.dispose()
    expect(published.at(-1)?.name).toBe('catppuccin-latte')
    expect(published.at(-1)?.appearance).toBe('light')
  })

  test('watches the dconf folder instead of keeping a gsettings child', async () => {
    const root = home()
    const dir = dconfUserDir({}, root)
    expect(dir).toBe(join(root, '.config', 'dconf'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'user'), 'one')
    const changes: number[] = []
    const stop = colorSchemeMonitor(
      {},
      root
    )((): void => {
      changes.push(Date.now())
    })
    expect(stop).toBeFunction()
    // dconf writes a temporary file and renames it over `user`.
    writeFileSync(join(dir, 'user.tmp'), 'two')
    renameSync(join(dir, 'user.tmp'), join(dir, 'user'))
    const deadline = Date.now() + 3000
    while (changes.length === 0 && Date.now() < deadline) await Bun.sleep(20)
    stop?.()
    expect(changes.length).toBeGreaterThan(0)
  })
})

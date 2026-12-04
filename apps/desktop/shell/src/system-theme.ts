// Appearance › Follow system theme, the shell side. Linux desktops do not hand a palette to apps,
// so the shell reads what the desktop already writes down and reports it to the renderer:
//
// - Omarchy keeps the active theme in `~/.local/state/omarchy/current` (4.x; older releases used
//   `~/.config/omarchy/current`): `theme.name` names it and `theme/` is a generated copy of the
//   theme, swapped in whole on a switch (`rm -rf theme; mv next-theme theme`, then a new
//   `theme.generation` and `theme.name`). `theme/colors.toml` is the canonical palette with its
//   `mode`; `theme/alacritty.toml` carries the full sixteen-colour terminal ramp.
// - Any other freedesktop session reports only dark or light, through the GNOME interface
//   `color-scheme` key that the settings portal also serves.
//
// The renderer maps an Omarchy theme name onto the catalogue and, for a theme the catalogue does
// not have, imports the palette read here. The shell watches the Omarchy folder and the GNOME key,
// and publishes every change, so a theme switch on the desktop restyles Adea while it runs.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import { basename, join } from 'node:path'

export const SYSTEM_THEME_CHANGED_EVENT = 'system-theme-changed'

export type SystemThemeAppearance = 'light' | 'dark'

export type SystemThemePalette = Readonly<{
  background: string
  foreground: string
  accent?: string
  cursor?: string
  selection?: string
  /** The sixteen ANSI colours, black to bright white. */
  ansi: readonly string[]
}>

export type SystemThemeSnapshot = Readonly<{
  /** Where the theme came from; `none` when the desktop reports nothing Adea can follow. */
  source: 'omarchy' | 'freedesktop' | 'none'
  /** The Omarchy theme folder's name (`catppuccin`, `tokyo-night`); null for other sources. */
  name: string | null
  appearance: SystemThemeAppearance | null
  /** The Omarchy theme's own colours, when its folder carries a readable palette. */
  palette: SystemThemePalette | null
}>

export const NO_SYSTEM_THEME: SystemThemeSnapshot = Object.freeze({
  source: 'none',
  name: null,
  appearance: null,
  palette: null,
})

/** A palette file is a few hundred bytes; anything far larger is not one. */
const MAX_PALETTE_BYTES = 64 * 1024
const THEME_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/
const HEX = /^(?:#|0x)([0-9a-f]{6})(?:[0-9a-f]{2})?$/i

function hex(value: string | undefined): string | undefined {
  const match = value === undefined ? null : HEX.exec(value.trim())
  return match ? `#${match[1]!.toLowerCase()}` : undefined
}

/**
 * The `key = "value"` pairs of a small TOML file, keyed `section.key` (`colors.primary.background`)
 * or bare `key` at the top. Palette files use nothing else; tables of tables, arrays and multi-line
 * strings are skipped rather than parsed.
 */
function parseFlatToml(text: string): ReadonlyMap<string, string> {
  const values = new Map<string, string>()
  let section = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const header = /^\[\s*([A-Za-z0-9_.-]+)\s*\]$/.exec(line)
    if (header) {
      section = header[1]!
      continue
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(line)
    if (!pair) continue
    const value = pair[2] ?? pair[3] ?? pair[4] ?? ''
    values.set(section ? `${section}.${pair[1]}` : pair[1]!, value)
  }
  return values
}

const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const

/** The sixteen ANSI colours from `color0`…`color15`, when a file lists them that way. */
function numberedAnsi(values: ReadonlyMap<string, string>): string[] | undefined {
  const ansi = Array.from({ length: 16 }, (_, index) => hex(values.get(`color${index}`)))
  return ansi.every((color) => color !== undefined) ? (ansi as string[]) : undefined
}

/**
 * The ramp from Omarchy's named keys (`red`, `bright_red`, `muted`…), laid out the way its own
 * generated `alacritty.toml` lays them: black is the canvas, white the text, bright black `muted`.
 */
function namedAnsi(
  values: ReadonlyMap<string, string>,
  background: string,
  foreground: string
): string[] | undefined {
  const hues = ANSI_NAMES.slice(1, 7).map((name) => hex(values.get(name)))
  if (hues.some((color) => color === undefined)) return undefined
  const normal = [background, ...(hues as string[]), foreground]
  const bright = normal.map((color, index) => {
    if (index === 0) return hex(values.get('muted')) ?? hex(values.get('bright_black')) ?? color
    if (index === 7) return hex(values.get('bright_foreground')) ?? color
    return hex(values.get(`bright_${ANSI_NAMES[index]}`)) ?? color
  })
  return [...normal, ...bright]
}

/**
 * Omarchy's `colors.toml`: `mode`, `background`, `foreground`, `accent`, `selection`, `cursor`, and
 * the hues either named (`red`, `bright_red`; 4.x) or numbered (`color0`…`color15`).
 */
export function paletteFromColorsToml(text: string): SystemThemePalette | null {
  const values = parseFlatToml(text)
  const background = hex(values.get('background'))
  const foreground = hex(values.get('foreground'))
  if (!background || !foreground) return null
  const ansi = numberedAnsi(values) ?? namedAnsi(values, background, foreground)
  if (!ansi) return null
  const accent = hex(values.get('accent'))
  const cursor = hex(values.get('cursor'))
  const selection = hex(values.get('selection')) ?? hex(values.get('selection_background'))
  return {
    background,
    foreground,
    ...(accent ? { accent } : {}),
    ...(cursor ? { cursor } : {}),
    ...(selection ? { selection } : {}),
    ansi,
  }
}

/** The `mode` a `colors.toml` declares (`theme_type` on older themes). */
export function modeFromColorsToml(text: string): SystemThemeAppearance | null {
  const values = parseFlatToml(text)
  const mode = (values.get('mode') ?? values.get('theme_type'))?.toLowerCase()
  return mode === 'light' || mode === 'dark' ? mode : null
}

/** An Alacritty colour file: `[colors.primary]`, `[colors.normal]`, `[colors.bright]`. */
export function paletteFromAlacrittyToml(text: string): SystemThemePalette | null {
  const values = parseFlatToml(text)
  const background = hex(values.get('colors.primary.background'))
  const foreground = hex(values.get('colors.primary.foreground'))
  if (!background || !foreground) return null
  const ansi = [
    ...ANSI_NAMES.map((name) => hex(values.get(`colors.normal.${name}`))),
    ...ANSI_NAMES.map((name) => hex(values.get(`colors.bright.${name}`))),
  ]
  if (ansi.some((color) => color === undefined)) return null
  const cursor = hex(values.get('colors.cursor.cursor'))
  const selection = hex(values.get('colors.selection.background'))
  return {
    background,
    foreground,
    ...(cursor ? { cursor } : {}),
    ...(selection ? { selection } : {}),
    ansi: ansi as string[],
  }
}

function relativeLuminance(color: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/** `'prefer-dark'` and `'prefer-light'` from `gsettings get …color-scheme`; null for `default`. */
export function appearanceFromColorScheme(output: string): SystemThemeAppearance | null {
  const value = output.trim().replace(/^'|'$/g, '')
  return value === 'prefer-dark' ? 'dark' : value === 'prefer-light' ? 'light' : null
}

function readSmall(path: string): string | undefined {
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > MAX_PALETTE_BYTES) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function xdgDir(value: string | undefined, fallback: string): string {
  return value?.startsWith('/') ? value : fallback
}

/**
 * Where Omarchy keeps its active theme, newest layout first: the state home (4.x), then the
 * config home (earlier releases).
 */
export function omarchyCurrentDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  return [
    join(xdgDir(env.XDG_STATE_HOME, join(home, '.local', 'state')), 'omarchy', 'current'),
    join(xdgDir(env.XDG_CONFIG_HOME, join(home, '.config')), 'omarchy', 'current'),
  ]
}

/** The active Omarchy theme, or null when this session is not running Omarchy. */
export function readOmarchyTheme(currentDir: string): SystemThemeSnapshot | null {
  const themeDir = join(currentDir, 'theme')
  if (!existsSync(themeDir)) return null
  let name = readSmall(join(currentDir, 'theme.name'))?.trim()
  if (!name) {
    try {
      // A link names its target; a copied folder (newer releases) carries `theme.name` instead.
      name = lstatSync(themeDir).isSymbolicLink()
        ? basename(readlinkSync(themeDir).replace(/\/+$/, ''))
        : basename(realpathSync(themeDir))
    } catch {
      return null
    }
  }
  if (!name || !THEME_NAME.test(name) || name === 'theme') return null
  const colors = readSmall(join(themeDir, 'colors.toml'))
  const alacritty = readSmall(join(themeDir, 'alacritty.toml'))
  const fromColors = colors === undefined ? null : paletteFromColorsToml(colors)
  const fromAlacritty = alacritty === undefined ? null : paletteFromAlacrittyToml(alacritty)
  // colors.toml decides the canvas, text, accent and selection; alacritty.toml, generated from it,
  // has the exact terminal ramp Omarchy paints its terminals with.
  const palette =
    fromColors && fromAlacritty
      ? { ...fromColors, ansi: fromAlacritty.ansi }
      : (fromColors ?? fromAlacritty)
  // Omarchy's own precedence (omarchy-theme-color): the declared mode, a light.mode marker, then
  // the canvas's luminance.
  const appearance: SystemThemeAppearance =
    (colors === undefined ? null : modeFromColorsToml(colors)) ??
    (existsSync(join(themeDir, 'light.mode'))
      ? 'light'
      : palette && relativeLuminance(palette.background) > 0.4
        ? 'light'
        : 'dark')
  return { source: 'omarchy', name: name.toLowerCase(), appearance, palette }
}

type SystemThemeHostOptions = Readonly<{
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  home: string
  publish: (event: string, payload: SystemThemeSnapshot) => void
  log?: (line: string) => void
  /** Reads GNOME's `color-scheme` key; tests inject one. */
  readColorScheme?: () => Promise<string | undefined>
  /** Watches the GNOME key (dconf folder, else `gsettings monitor`); tests inject a fake or none. */
  monitorColorScheme?: (onChange: () => void) => (() => void) | undefined
  debounceMs?: number
}>

export type SystemThemeHost = Readonly<{
  snapshot: () => Promise<SystemThemeSnapshot>
  dispose: () => void
}>

function gsettingsColorScheme(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'gsettings',
      ['get', 'org.gnome.desktop.interface', 'color-scheme'],
      { timeout: 1500, maxBuffer: 4096 },
      (error, stdout) => resolve(error ? undefined : String(stdout))
    )
  })
}

/**
 * Where dconf keeps the user's settings database. dconf replaces `user` by rename on every write,
 * so the folder is what gets watched.
 */
export function dconfUserDir(env: NodeJS.ProcessEnv, home: string): string {
  return join(xdgDir(env.XDG_CONFIG_HOME, join(home, '.config')), 'dconf')
}

/**
 * Watches the GNOME `color-scheme` key. With the dconf backend (every GNOME, KDE-with-GTK and
 * Omarchy session) a write lands in `~/.config/dconf/user`, so a folder watch in this process sees
 * it and costs nothing while idle. Only without a dconf folder does it fall back to a long-lived
 * `gsettings monitor` child, which holds GLib and GIO for the whole session (about 20 MB PSS
 * measured on Omarchy, 2026-12-04).
 */
export function colorSchemeMonitor(
  env: NodeJS.ProcessEnv,
  home: string
): (onChange: () => void) => (() => void) | undefined {
  return (onChange) => {
    const dir = dconfUserDir(env, home)
    if (existsSync(dir)) {
      try {
        const watcher = watch(dir, { persistent: false }, (_event, file) => {
          if (file === null || file === 'user') onChange()
        })
        watcher.on('error', () => undefined)
        return () => watcher.close()
      } catch {
        // Fall through to the gsettings child.
      }
    }
    return gsettingsMonitor(onChange)
  }
}

function gsettingsMonitor(onChange: () => void): (() => void) | undefined {
  let child: ChildProcess
  try {
    child = spawn('gsettings', ['monitor', 'org.gnome.desktop.interface', 'color-scheme'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return undefined
  }
  child.on('error', () => undefined)
  child.stdout?.on('data', () => onChange())
  return () => {
    child.kill()
  }
}

function sameSnapshot(a: SystemThemeSnapshot, b: SystemThemeSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * The shell's system theme reader. On Linux it reads Omarchy first and the GNOME key second, and
 * publishes `system-theme-changed` when either changes. Every other platform answers `none`: the
 * webview already follows macOS and Windows dark mode through `prefers-color-scheme`.
 */
export function createSystemThemeHost(options: SystemThemeHostOptions): SystemThemeHost {
  if (options.platform !== 'linux') {
    return { snapshot: async () => NO_SYSTEM_THEME, dispose: () => undefined }
  }
  const currentDirs = omarchyCurrentDirs(options.env, options.home)
  const readColorScheme = options.readColorScheme ?? gsettingsColorScheme
  const debounceMs = options.debounceMs ?? 150
  let last: SystemThemeSnapshot | undefined
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const watchers: FSWatcher[] = []

  async function read(): Promise<SystemThemeSnapshot> {
    for (const currentDir of currentDirs) {
      const omarchy = readOmarchyTheme(currentDir)
      if (omarchy) return omarchy
    }
    const appearance = appearanceFromColorScheme((await readColorScheme()) ?? '')
    return appearance
      ? { source: 'freedesktop', name: null, appearance, palette: null }
      : NO_SYSTEM_THEME
  }

  function closeWatchers() {
    for (const watcher of watchers.splice(0)) watcher.close()
  }

  function watchOmarchy() {
    closeWatchers()
    // `current` sees the theme folder swapped and `theme.name` rewritten; `current/theme` sees a
    // theme regenerated in place. The inner watch is re-made after each change, since a swap leaves
    // it on the removed folder.
    for (const path of currentDirs.flatMap((dir) => [dir, join(dir, 'theme')])) {
      if (!existsSync(path)) continue
      try {
        const watcher = watch(path, { persistent: false }, () => schedule())
        watcher.on('error', () => undefined)
        watchers.push(watcher)
      } catch (error) {
        options.log?.(`system theme: cannot watch ${path}: ${String(error)}`)
      }
    }
  }

  function schedule() {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void refresh()
    }, debounceMs)
  }

  async function refresh() {
    const next = await read()
    if (disposed) return
    watchOmarchy()
    if (last !== undefined && sameSnapshot(last, next)) return
    const first = last === undefined
    last = next
    if (!first) options.publish(SYSTEM_THEME_CHANGED_EVENT, next)
  }

  watchOmarchy()
  const stopMonitor = (options.monitorColorScheme ?? colorSchemeMonitor(options.env, options.home))(
    schedule
  )

  return {
    async snapshot() {
      if (last === undefined) await refresh()
      return last ?? NO_SYSTEM_THEME
    },
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      closeWatchers()
      stopMonitor?.()
    },
  }
}

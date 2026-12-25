/**
 * Following the desktop's theme, the renderer's half. The desktop shell reports the desktop's
 * theme on Linux (`system_theme_snapshot`, `system-theme-changed`): the active Omarchy theme with
 * its palette, or only dark or light from the GNOME colour-scheme key. There is no switch for it.
 * The mode stays System, and System is the desktop's dark or light wherever the desktop reports one
 * (the window's colour-scheme query answers with the report: `desktop-color-scheme.ts` in the web
 * app) and the OS light or dark elsewhere (macOS, Windows, the web lane). While the user has not
 * picked a mode or a theme, Adea also follows the desktop's theme: an Omarchy theme the catalogue
 * has is selected by id (Omarchy's Catppuccin is the catalogue's Catppuccin Mocha), one it lacks is
 * imported from its own colours, and a plain freedesktop session needs nothing beyond System.
 * Following never writes a light or dark mode, so the appearance keeps reading System.
 */
import { browserStorage } from '@adea-ai/state/persisted-storage'
import {
  APPEARANCE_STORAGE_KEY,
  defaultAppearancePreferences,
} from '@adea-ai/app-framework/appearance-preferences'
import { createSignal } from 'solid-js'

export type SystemThemeAppearance = 'light' | 'dark'

export type SystemThemePalette = Readonly<{
  background: string
  foreground: string
  accent?: string
  cursor?: string
  selection?: string
  ansi: readonly string[]
}>

/** The shell's report, as `apps/desktop/shell/src/system-theme.ts` sends it. */
export type SystemThemeSnapshot = Readonly<{
  source: 'omarchy' | 'freedesktop' | 'none'
  name: string | null
  appearance: SystemThemeAppearance | null
  palette: SystemThemePalette | null
}>

/** The imported-theme id an Omarchy theme the catalogue lacks is mirrored under; one entry, rewritten. */
export const SYSTEM_THEME_IMPORT_ID = 'custom-system-theme'

export const FOLLOW_SYSTEM_THEME_STORAGE_KEY = 'adea.appearance.follow-system.v1'

const HEX = /^#[0-9a-f]{6}$/

function isPalette(value: unknown): value is SystemThemePalette {
  if (typeof value !== 'object' || value === null) return false
  const palette = value as Record<string, unknown>
  const optional = (key: string) => palette[key] === undefined || HEX.test(String(palette[key]))
  return (
    HEX.test(String(palette.background)) &&
    HEX.test(String(palette.foreground)) &&
    optional('accent') &&
    optional('cursor') &&
    optional('selection') &&
    Array.isArray(palette.ansi) &&
    palette.ansi.length === 16 &&
    palette.ansi.every((color) => HEX.test(String(color)))
  )
}

/** A shell report, checked field by field; anything malformed reads as no system theme. */
export function parseSystemThemeSnapshot(value: unknown): SystemThemeSnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const source = record.source
  if (source !== 'omarchy' && source !== 'freedesktop' && source !== 'none') return undefined
  const appearance =
    record.appearance === 'light' || record.appearance === 'dark' ? record.appearance : null
  const name =
    typeof record.name === 'string' && /^[a-z0-9][a-z0-9._ -]{0,63}$/.test(record.name)
      ? record.name
      : null
  if (source === 'none') return { source, name: null, appearance: null, palette: null }
  if (appearance === null) return undefined
  if (source === 'omarchy' && name === null) return undefined
  return {
    source,
    name: source === 'omarchy' ? name : null,
    appearance,
    palette: source === 'omarchy' && isPalette(record.palette) ? record.palette : null,
  }
}

/**
 * Omarchy theme names whose catalogue id differs from the name, by appearance. Every other name is
 * tried as-is and under the catalogue's `omarchy-` prefix, so catalogue additions and community
 * themes named like an existing theme match without an alias.
 */
const OMARCHY_CATALOGUE_IDS: Readonly<
  Record<string, Partial<Record<SystemThemeAppearance, string>>>
> = {
  catppuccin: { dark: 'catppuccin-mocha', light: 'catppuccin-latte' },
  'catppuccin-mocha': { dark: 'catppuccin-mocha' },
  'catppuccin-macchiato': { dark: 'catppuccin-macchiato' },
  'catppuccin-frappe': { dark: 'catppuccin-frappe' },
  'tokyo-night': { dark: 'tokyonight-night', light: 'tokyonight-day' },
  'tokyo-night-storm': { dark: 'tokyonight-storm' },
  'tokyo-night-day': { light: 'tokyonight-day' },
  everforest: { dark: 'everforest-dark', light: 'everforest-light' },
  gruvbox: { dark: 'gruvbox-dark', light: 'gruvbox-light' },
  'gruvbox-light': { light: 'gruvbox-light' },
  nord: { dark: 'nord', light: 'nord-light' },
  // Omarchy's Rosé Pine is the light Dawn variant.
  'rose-pine': { dark: 'rosepine', light: 'rosepine-dawn' },
  'rose-pine-dawn': { light: 'rosepine-dawn' },
  'rose-pine-moon': { dark: 'rosepine-moon' },
  'one-dark': { dark: 'one-dark' },
  onedark: { dark: 'one-dark' },
  solarized: { dark: 'solarized-dark', light: 'solarized-light' },
  ayu: { dark: 'ayu', light: 'ayu-light' },
  flexoki: { light: 'flexoki-light', dark: 'flexoki-dark' },
}

/** A catalogue id lookup: the theme with that id and its appearance, or undefined. */
export type ThemeLookup = (id: string) => { appearance: SystemThemeAppearance } | undefined

/**
 * The catalogue's lookup, imported on first use. The catalogue holds every theme Adea ships,
 * and a static import would load it at desktop start for a match only an Omarchy report needs.
 */
export async function loadThemeLookup(): Promise<ThemeLookup> {
  const { themeById } = await import('@adea-ai/ui/lib/themes')
  return themeById
}

/** The catalogue theme an Omarchy theme is, for its appearance, or undefined when there is none. */
export function catalogueThemeForSystem(
  name: string,
  appearance: SystemThemeAppearance,
  lookup: ThemeLookup
): string | undefined {
  const mapped = OMARCHY_CATALOGUE_IDS[name]?.[appearance]
  for (const id of [mapped, name, `omarchy-${name}`, name.replaceAll('-', '')]) {
    if (id === undefined) continue
    const theme = lookup(id)
    if (theme && theme.appearance === appearance) return id
  }
  return undefined
}

/** `tokyo-night` as `Tokyo Night`. */
function titleCase(name: string): string {
  return name
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(' ')
}

function channel(color: string, offset: number): number {
  return Number.parseInt(color.slice(offset, offset + 2), 16)
}

/** `a` moved `amount` of the way to `b`, in sRGB. Enough for surface steps off a terminal canvas. */
function mix(a: string, b: string, amount: number): string {
  const step = (offset: number) =>
    Math.round(channel(a, offset) + (channel(b, offset) - channel(a, offset)) * amount)
      .toString(16)
      .padStart(2, '0')
  return `#${step(1)}${step(3)}${step(5)}`
}

const ANSI_KEYS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

/**
 * A system palette as the theme importer's canonical document. A terminal palette names only a
 * canvas, text and sixteen hues, so the surface steps are mixed from the canvas toward the text,
 * the way the catalogue's own themes step their surfaces, and the status roles take the ANSI hues.
 * The importer still holds every role to its contrast floor.
 */
export function systemThemeDocument(
  name: string,
  appearance: SystemThemeAppearance,
  palette: SystemThemePalette
): string {
  const { background: bg, foreground: fg, ansi } = palette
  const accent = palette.accent ?? ansi[4]!
  return JSON.stringify({
    name: titleCase(name),
    appearance,
    colors: {
      background: bg,
      foreground: fg,
      surface: mix(bg, fg, 0.04),
      surfaceElevated: mix(bg, fg, 0.07),
      surfaceHover: mix(bg, fg, 0.1),
      surfaceActive: mix(bg, fg, 0.14),
      border: mix(bg, fg, 0.18),
      borderMuted: mix(bg, fg, 0.11),
      text: fg,
      textMuted: mix(fg, bg, 0.3),
      textSubtle: mix(fg, bg, 0.45),
      accent,
      accentForeground: bg,
      success: ansi[2],
      warning: ansi[3],
      error: ansi[1],
      info: ansi[6],
    },
    ansi: Object.fromEntries(ANSI_KEYS.map((key, index) => [key, ansi[index]])),
    ...(palette.cursor ? { cursor: palette.cursor } : {}),
    ...(palette.selection ? { selection: palette.selection } : {}),
  })
}

/*
 * The shell's latest report and the follow switch. The switch is device-local: a theme followed on
 * a Linux desktop says nothing about another machine.
 */

/**
 * Whether the stored appearance names a theme or mode the user picked: a mode other than System,
 * or a light or dark theme other than the defaults. An unreadable document counts as a choice, so
 * a preference the app cannot read is never followed over.
 */
export function hasChosenTheme(rawAppearance: string | null | undefined): boolean {
  if (rawAppearance === null || rawAppearance === undefined) return false
  try {
    const record = JSON.parse(rawAppearance) as Record<string, unknown> | null
    if (typeof record !== 'object' || record === null) return true
    const defaults = defaultAppearancePreferences
    return (
      (record.mode ?? defaults.mode) !== defaults.mode ||
      (record.lightThemeId ?? defaults.lightThemeId) !== defaults.lightThemeId ||
      (record.darkThemeId ?? defaults.darkThemeId) !== defaults.darkThemeId
    )
  } catch {
    return true
  }
}

/**
 * Whether Adea follows the desktop's theme, as stored: `1` yes, `0` no. With nothing stored it
 * follows, unless the user already picked a theme or mode. That first answer is written down, so
 * following (which sets the theme) never reads as a choice later.
 */
export function readFollowSystemTheme(
  store: Pick<Storage, 'getItem' | 'setItem'> | undefined
): boolean {
  try {
    const stored = store?.getItem(FOLLOW_SYSTEM_THEME_STORAGE_KEY)
    if (stored === '1') return true
    if (stored === '0') return false
    const follow = !hasChosenTheme(store?.getItem(APPEARANCE_STORAGE_KEY))
    store?.setItem(FOLLOW_SYSTEM_THEME_STORAGE_KEY, follow ? '1' : '0')
    return follow
  } catch {
    return true
  }
}

/** The part of the appearance selection that following sets and a user's pick changes. */
export type FollowedSelection = Readonly<{
  appearance: string
  lightThemeId: string
  darkThemeId: string
}>

/**
 * Whether to follow after the selection changed, given the selection following last left. The
 * same selection is no choice (undefined). Any other is the user's: picking System follows the
 * desktop again, picking a mode or a theme stops following.
 */
export function followAfterSelectionChange(
  current: FollowedSelection,
  ours: FollowedSelection
): boolean | undefined {
  if (
    current.appearance === ours.appearance &&
    current.lightThemeId === ours.lightThemeId &&
    current.darkThemeId === ours.darkThemeId
  ) {
    return undefined
  }
  return current.appearance === 'system' && ours.appearance !== 'system'
}

const [snapshot, setSnapshot] = createSignal<SystemThemeSnapshot | undefined>(undefined)
const [follow, setFollow] = createSignal(readFollowSystemTheme(browserStorage()))

// A theme picked in another window counts here too: a window still following would write the
// desktop's next theme over it. Resuming waits for a reload, because following writes this window's
// whole appearance, which can be older than the one just saved there.
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key === FOLLOW_SYSTEM_THEME_STORAGE_KEY && event.newValue === '0') setFollow(false)
  })

/**
 * The selection change following makes for a report: the mode back to System (an older build wrote
 * the desktop's dark or light as the mode while following, and following means no mode was picked),
 * and the desktop's theme in the slot for its appearance when there is one. Empty when nothing
 * changes.
 */
export function followPatch(
  selection: FollowedSelection,
  appearance: SystemThemeAppearance,
  themeId: string | undefined
): { mode?: 'system'; lightThemeId?: string; darkThemeId?: string } {
  const slot = appearance === 'light' ? 'lightThemeId' : 'darkThemeId'
  return {
    ...(selection.appearance === 'system' ? {} : { mode: 'system' as const }),
    ...(themeId === undefined || selection[slot] === themeId ? {} : { [slot]: themeId }),
  }
}

/**
 * The shell's last readable report as it came, `none` included; undefined before the first one.
 * The window's colour scheme keeps its last answer until a report arrives.
 */
export function systemThemeSnapshot(): SystemThemeSnapshot | undefined {
  return snapshot()
}

/** The desktop's theme, once the shell reported one Adea can follow. */
export function systemTheme(): SystemThemeSnapshot | undefined {
  const current = snapshot()
  return current && current.source !== 'none' ? current : undefined
}

/** Records the shell's report; a malformed one clears it. */
export function reportSystemTheme(value: unknown): void {
  setSnapshot(parseSystemThemeSnapshot(value))
}

export function followSystemTheme(): boolean {
  return follow()
}

/** Takes over the answer another window saved. */
export function reloadFollowSystemTheme(): void {
  setFollow(readFollowSystemTheme(browserStorage()))
}

export function setFollowSystemTheme(next: boolean): void {
  setFollow(next)
  try {
    browserStorage()?.setItem(FOLLOW_SYSTEM_THEME_STORAGE_KEY, next ? '1' : '0')
  } catch {
    // Following still holds for this session.
  }
}

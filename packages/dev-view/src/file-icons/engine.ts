// The heavy half of file icons: the whole Catppuccin icon set (about 300 kB) and
// the lookup rules. Load it only through `file-icon.tsx`, which imports it on
// first use so views that never list a file do not pay for it.
//
// Adapted from Terax's explorer icon engine (Apache-2.0); icons from the
// Catppuccin VS Code icon theme via @iconify-json/catppuccin (MIT). See NOTICE.
import catppuccin from '../app-icons/file-icons.json'
import { decodeSvgBody } from '../app-icons/svg-body-codec'

import { fileExtensions, fileNames, folderNames } from './maps'

export type IconifySet = Readonly<{
  icons: Readonly<Record<string, { body: string } | string>>
  aliases?: Readonly<Record<string, { parent: string }>>
  width?: number
  height?: number
}>

export type IconMaps = Readonly<{
  fileNames: Readonly<Record<string, string>>
  fileExtensions: Readonly<Record<string, string>>
  folderNames: Readonly<Record<string, string>>
}>

export type IconPalette = Readonly<{
  /** Cache key identifying the active theme variant. */
  key: string
  foreground: string
  muted: string
  red: string
  brightRed: string
  yellow: string
  brightYellow: string
  green: string
  cyan: string
  brightCyan: string
  blue: string
  brightBlue: string
  magenta: string
  brightMagenta: string
}>

export type IconEngine = Readonly<{
  /** A data URL for an exact Catppuccin icon name (e.g. `git`, `bash`, `python`). */
  iconUrl(name: string, palette?: IconPalette): string
  /**
   * A data URL for a file's icon, from its name (a path's last segment). `extra` (apps' mappings)
   * goes before ADEA's own; an icon name it gives that the set lacks falls back to ADEA's choice.
   */
  fileIconUrl(name: string, palette?: IconPalette, extra?: Partial<IconMaps>): string
  /** A data URL for a folder's icon; `open` when it is expanded. */
  folderIconUrl(
    name: string,
    open: boolean,
    palette?: IconPalette,
    extra?: Partial<IconMaps>
  ): string
}>

/** Everything after the first dot, so `a.test.ts` tries `test.ts`, then `ts`. */
function extensionOf(name: string): string {
  const dot = name.indexOf('.', 1)
  return dot === -1 || dot === name.length - 1 ? '' : name.slice(dot + 1)
}

/**
 * Maps a Catppuccin Macchiato hex color from `@iconify-json/catppuccin` onto the active theme's
 * palette by HSL hue, saturation and lightness (so Latte/light, Mocha/dark, Frappé and custom
 * themes all recolor cleanly without hardcoding a competing palette table).
 */
function mapHexColor(hex: string, palette: IconPalette): string {
  const r = Number.parseInt(hex.slice(0, 2), 16) / 255
  const g = Number.parseInt(hex.slice(2, 4), 16) / 255
  const b = Number.parseInt(hex.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const delta = max - min
  const l = (max + min) / 2
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1))
  let h = 0
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta + (g < b ? 6 : 0)) * 60
    else if (max === g) h = ((b - r) / delta + 2) * 60
    else h = ((r - g) / delta + 4) * 60
  }
  if (s < 0.25) return palette.muted
  if (l > 0.86 && h >= 200 && h <= 250) return palette.foreground
  if (h >= 340 || h < 15) return l > 0.8 ? palette.brightRed : palette.red
  if (h < 60) return l > 0.75 ? palette.brightYellow : palette.yellow
  if (h < 155) return palette.green
  if (h < 205) return l > 0.7 ? palette.brightCyan : palette.cyan
  if (h < 255) return l > 0.8 ? palette.brightBlue : palette.blue
  return l > 0.82 ? palette.brightMagenta : palette.magenta
}

function recolorBody(body: string, palette: IconPalette): string {
  return body.replace(/#([0-9a-fA-F]{6})\b/g, (_match, hex: string) => mapHexColor(hex, palette))
}

const MAX_CACHED_URLS = 4000

/** Pure, so the lookup order is testable against a tiny set. */
export function createIconEngine(set: IconifySet, maps: IconMaps): IconEngine {
  const box = `0 0 ${set.width ?? 16} ${set.height ?? 16}`
  const urls = new Map<string, string | null>()

  const url = (icon: string, palette?: IconPalette): string | null => {
    const cacheKey = palette ? `${palette.key}\0${icon}` : icon
    const cached = urls.get(cacheKey)
    if (cached !== undefined) return cached
    const entry = set.icons[icon] ?? set.icons[set.aliases?.[icon]?.parent ?? '']
    const rawBody = typeof entry === 'string' ? decodeSvgBody(entry) : entry?.body
    const body = rawBody && palette ? recolorBody(rawBody, palette) : rawBody
    const made = body
      ? `data:image/svg+xml;utf8,${encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${body}</svg>`
        )}`
      : null
    if (urls.size >= MAX_CACHED_URLS) urls.clear()
    urls.set(cacheKey, made)
    return made
  }

  return {
    iconUrl(name, palette) {
      return url(name, palette) ?? ''
    },
    fileIconUrl(name, palette, extra) {
      const lower = name.toLowerCase()
      for (const named of [extra?.fileNames?.[lower], maps.fileNames[lower]]) {
        const found = named ? url(named, palette) : null
        if (found) return found
      }
      for (let ext = extensionOf(lower); ext; ext = extensionOf(ext)) {
        const own = extra?.fileExtensions?.[ext]
        const found =
          (own ? url(own, palette) : null) ?? url(maps.fileExtensions[ext] ?? ext, palette)
        if (found) return found
      }
      return url('file', palette) ?? ''
    },
    folderIconUrl(name, open, palette, extra) {
      const lower = name.toLowerCase()
      const mapped = extra?.folderNames?.[lower]
      if (mapped) {
        const found = (open ? url(`${mapped}-open`, palette) : null) ?? url(mapped, palette)
        if (found) return found
      }
      const icon = maps.folderNames[lower] ?? `folder-${lower}`
      const own = (open ? url(`${icon}-open`, palette) : null) ?? url(icon, palette)
      return own ?? url(open ? 'folder-open' : 'folder', palette) ?? ''
    },
  }
}

export const iconEngine: IconEngine = createIconEngine(catppuccin, {
  fileNames,
  fileExtensions,
  folderNames,
})

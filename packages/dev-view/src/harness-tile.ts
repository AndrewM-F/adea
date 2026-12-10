// The full-colour tile an app or harness shows as, like its icon in a dock: either a full-colour
// icon from `@iconify-json/thesvg-color` centered on a subtle squircle tile (matching light/dark
// appearance), or a monochrome mark on its brand colour (for Pi and plain shells). All literal
// tile colours live in `harness-tile-colors.json`.
import tileColors from './harness-tile-colors.json'

export type TileAppearance = 'light' | 'dark'
export type ColorSvgIcon = Readonly<{ viewBox: string; body: string }>

type TileColors = Readonly<{ background: string; mark: string }>
type TileSurface = Readonly<{ top: string; bottom: string; border: string }>
type TileMark = Readonly<{ viewBox: string; paths: readonly string[]; evenodd: boolean }>

const colors = tileColors as Readonly<{
  default: TileColors
  shell: TileColors
  surface: Readonly<Record<TileAppearance, TileSurface>>
  harnesses: Readonly<Record<string, TileColors>>
}>

const escape = (value: string) =>
  value.replace(/[&<>"]/g, (char) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[char]};`)

const urls = new Map<string, string>()

/** A data URL for a full-colour icon without a tile (for menus, lists, and pane headers). */
export function colorIconUrl(
  appId: string,
  icon: ColorSvgIcon,
  appearance: TileAppearance
): string {
  const key = `icon|${appearance}|${appId}`
  const cached = urls.get(key)
  if (cached) return cached
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escape(icon.viewBox)}">${icon.body}</svg>`
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(key, url)
  return url
}

/** A data URL for a full-colour squircle tile (for active session tabs). */
export function colorTileUrl(
  appId: string,
  icon: ColorSvgIcon,
  appearance: TileAppearance
): string {
  const key = `tile|${appearance}|${appId}`
  const cached = urls.get(key)
  if (cached) return cached
  const surface = colors.surface[appearance]
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<defs><linearGradient id="t" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${escape(surface.top)}"/>` +
    `<stop offset="100%" stop-color="${escape(surface.bottom)}"/>` +
    `</linearGradient></defs>` +
    `<rect width="24" height="24" fill="url(#t)"/>` +
    `<rect x="0.5" y="0.5" width="23" height="23" rx="4.5" fill="none" stroke="${escape(surface.border)}"/>` +
    `<svg x="4" y="4" width="16" height="16" viewBox="${escape(icon.viewBox)}">${icon.body}</svg>` +
    `</svg>`
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(key, url)
  return url
}

/**
 * A data URL for the tile of `harnessId` (undefined: a plain shell). `mark` is the harness's mark;
 * without one the tile shows `initial`.
 */
export function harnessTileUrl(
  harnessId: string | undefined,
  mark: TileMark | undefined,
  initial?: string
): string {
  const key = `${harnessId ?? ''}|${mark ? 'm' : (initial ?? '')}`
  const cached = urls.get(key)
  if (cached) return cached
  const palette =
    harnessId === undefined
      ? colors.shell
      : Object.hasOwn(colors.harnesses, harnessId)
        ? colors.harnesses[harnessId]!
        : colors.default
  const fill = escape(palette.mark)
  const glyph =
    harnessId === undefined
      ? `<path d="m6 8 4 4-4 4M12 17h6" fill="none" stroke="${fill}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`
      : mark
        ? `<svg x="5" y="5" width="14" height="14" viewBox="${escape(mark.viewBox)}">${mark.paths
            .map(
              (d) =>
                `<path d="${escape(d)}" fill="${fill}"${mark.evenodd ? ' fill-rule="evenodd"' : ''}/>`
            )
            .join('')}</svg>`
        : `<text x="12" y="16.5" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" font-weight="600" fill="${fill}">${escape(initial ?? '')}</text>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="${escape(palette.background)}"/>${glyph}</svg>`
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(key, url)
  return url
}

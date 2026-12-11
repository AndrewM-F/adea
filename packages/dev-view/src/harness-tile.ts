// The full-colour tile an app or harness shows as, like its icon in a dock: a squircle holding
// either a full-colour icon from `@iconify-json/thesvg-color` on a subtle surface (matching
// light/dark appearance), our own glyph on the app's colour (TUIs with no logo of their own), or
// a monochrome mark on its brand colour (Pi, plain shells). Every tile is the same squircle, drawn
// in the SVG itself so its corners are transparent and a tile stacked behind shows round them.
// All literal tile colours live in `harness-tile-colors.json` and `app-icons/app-glyphs.json`.
import tileColors from './harness-tile-colors.json'

export type TileAppearance = 'light' | 'dark'
export type ColorSvgIcon = Readonly<{ viewBox: string; body: string }>

type TileColors = Readonly<{ background: string; mark: string }>
type TileSurface = Readonly<{ top: string; bottom: string; border: string }>
type TileMark = Readonly<{ viewBox: string; paths: readonly string[]; evenodd: boolean }>

const colors = tileColors as Readonly<{
  default: TileColors
  shell: TileColors
  gloss: string
  /**
   * The colour a one-colour logo is drawn in when its own colour would vanish on the appearance's
   * surface (OpenCode's black mark in dark mode, a white mark in light mode).
   */
  monoMark: Readonly<Record<TileAppearance, string>>
  /** Apps whose only logo is a dark one: their tile keeps the light surface in dark mode too. */
  lightSurface: readonly string[]
  /** Apps whose only logo is a white one: their tile keeps the dark surface in light mode too. */
  darkSurface: readonly string[]
  surface: Readonly<Record<TileAppearance, TileSurface>>
  harnesses: Readonly<Record<string, TileColors>>
}>

/** One shape of a stroke-drawn glyph on a 24 grid: its element and attributes (Lucide's form). */
export type GlyphNode = readonly [string, Readonly<Record<string, string>>]
/** An app drawn with our own glyph: the glyph's shapes, the tile's colour and the glyph's. */
export type GlyphTile = Readonly<{ nodes: readonly GlyphNode[]; background: string; mark?: string }>

/**
 * The squircle every tile is: a superellipse (|x|^5 + |y|^5 = 1) filling the 24 grid, the
 * continuous-corner shape app icons use, rather than a rounded square's sudden corners.
 */
export const SQUIRCLE_PATH: string = (() => {
  const points: string[] = []
  const steps = 72
  for (let index = 0; index < steps; index++) {
    const angle = (index / steps) * 2 * Math.PI
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    const x = 12 + 12 * Math.sign(cos) * Math.abs(cos) ** 0.4
    const y = 12 + 12 * Math.sign(sin) * Math.abs(sin) ** 0.4
    points.push(`${x.toFixed(2)} ${y.toFixed(2)}`)
  }
  return `M${points.join('L')}Z`
})()

const ATTRIBUTE_NAMES: Readonly<Record<string, string>> = {
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  fillRule: 'fill-rule',
  clipRule: 'clip-rule',
}
const GLYPH_ELEMENTS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse'])

/** A squircle with the brand fill, a soft top-lit sheen and a hairline edge, then the content. */
function squircleTile(fill: string, content: string, edge?: string): string {
  const gloss = escape(colors.gloss)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${gloss}" stop-opacity="0.22"/>` +
    `<stop offset="55%" stop-color="${gloss}" stop-opacity="0"/>` +
    `</linearGradient></defs>` +
    `<path d="${SQUIRCLE_PATH}" fill="${fill}"/>` +
    `<path d="${SQUIRCLE_PATH}" fill="url(#g)"/>` +
    `<path d="${SQUIRCLE_PATH}" fill="none" stroke="${edge ?? gloss}" stroke-opacity="${edge ? 1 : 0.16}" stroke-width="0.6" transform="translate(0.3 0.3) scale(0.975)"/>` +
    content +
    `</svg>`
  )
}

const dataUrl = (svg: string) => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`

/** A data URL for an app drawn with our own glyph: the glyph on the app's colour. */
export function glyphTileUrl(appId: string, glyph: GlyphTile): string {
  const key = `glyph|${appId}`
  const cached = urls.get(key)
  if (cached) return cached
  const stroke = escape(glyph.mark ?? colors.default.mark)
  const shapes = glyph.nodes
    .filter(([element]) => GLYPH_ELEMENTS.has(element))
    .map(
      ([element, attributes]) =>
        `<${element}${Object.entries(attributes)
          .map(([name, value]) => ` ${ATTRIBUTE_NAMES[name] ?? name}="${escape(value)}"`)
          .join('')}/>`
    )
    .join('')
  const svg = squircleTile(
    escape(glyph.background),
    `<svg x="5.5" y="5.5" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">${shapes}</svg>`
  )
  const url = dataUrl(svg)
  urls.set(key, url)
  return url
}

const PAINT = /\b(fill|stroke|stop-color)="([^"]+)"/g
const SHAPE = /<(path|circle|rect|polygon|polyline|ellipse|line)\b([^>]*)>/g

/** A colour's relative luminance (0 black, 1 white), for #rgb/#rrggbb and black/white. */
function luminance(color: string): number | undefined {
  const name = color.toLowerCase()
  if (name === 'black') return 0
  if (name === 'white') return 1
  let hex = color.replace(/^#/, '')
  if (hex.length === 3) hex = [...hex].map((char) => char + char).join('')
  if (!/^[0-9a-f]{6}$/i.test(hex)) return undefined
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
}

/**
 * Whether every colour an icon paints is too dark for a dark surface (or too light for a light
 * one): a one-colour logo such as OpenCode's black mark, which would vanish. A shape with no fill
 * paints black. Logos with any colour of their own are left as they are.
 */
export function iconVanishesOn(body: string, appearance: TileAppearance): boolean {
  const painted: (number | undefined)[] = [...body.matchAll(PAINT)]
    .map((match) => match[2]!)
    .filter((color) => !['none', 'transparent', 'currentColor'].includes(color))
    .filter((color) => !color.startsWith('url('))
    .map(luminance)
  // A shape that names no fill paints black.
  if ([...body.matchAll(SHAPE)].some((match) => !/\bfill=/.test(match[2] ?? ''))) painted.push(0)
  if (painted.length === 0) return false
  return painted.every(
    (value) => value !== undefined && (appearance === 'dark' ? value < 0.06 : value > 0.85)
  )
}

/**
 * The icon's body as drawn on `appearance`: a one-colour logo that would vanish there is painted
 * in the appearance's mark colour instead; any other is unchanged.
 */
export function iconBodyFor(body: string, appearance: TileAppearance): string {
  if (!iconVanishesOn(body, appearance)) return body
  const mark = escape(colors.monoMark[appearance])
  const painted = body.replace(PAINT, (whole, attribute: string, color: string) =>
    color === 'none' || color === 'transparent' || color.startsWith('url(')
      ? whole
      : `${attribute}="${mark}"`
  )
  return `<g fill="${mark}">${painted}</g>`
}

const escape = (value: string) =>
  value.replace(/[&<>"]/g, (char) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[char]};`)

const urls = new Map<string, string>()

/** The surface `appId`'s logo needs: its own (light- or dark-only logo) or the appearance's. */
function tileSurface(appId: string, appearance: TileAppearance): TileAppearance {
  if (colors.lightSurface.includes(appId)) return 'light'
  if (colors.darkSurface.includes(appId)) return 'dark'
  return appearance
}

/**
 * Whether `appId`'s logo would vanish drawn bare in `appearance` (a dark-only logo in dark mode, a
 * white-only one in light mode): such a mark shows on its tile instead.
 */
export function logoNeedsTile(appId: string, appearance: TileAppearance): boolean {
  return tileSurface(appId, appearance) !== appearance
}

/** A data URL for a full-colour icon without a tile (for menus, lists, and pane headers). */
export function colorIconUrl(
  appId: string,
  icon: ColorSvgIcon,
  appearance: TileAppearance
): string {
  const key = `icon|${appearance}|${appId}`
  const cached = urls.get(key)
  if (cached) return cached
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escape(icon.viewBox)}">${iconBodyFor(icon.body, appearance)}</svg>`
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(key, url)
  return url
}

/** A data URL for a full-colour icon on a squircle surface tile (session tabs, pane lists). */
export function colorTileUrl(
  appId: string,
  icon: ColorSvgIcon,
  appearance: TileAppearance
): string {
  const key = `tile|${appearance}|${appId}`
  const cached = urls.get(key)
  if (cached) return cached
  const surfaceAppearance = tileSurface(appId, appearance)
  const surface = colors.surface[surfaceAppearance]
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<defs><linearGradient id="t" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${escape(surface.top)}"/>` +
    `<stop offset="100%" stop-color="${escape(surface.bottom)}"/>` +
    `</linearGradient></defs>` +
    `<path d="${SQUIRCLE_PATH}" fill="url(#t)"/>` +
    `<path d="${SQUIRCLE_PATH}" fill="none" stroke="${escape(surface.border)}" stroke-width="0.8" transform="translate(0.3 0.3) scale(0.975)"/>` +
    `<svg x="5" y="5" width="14" height="14" viewBox="${escape(icon.viewBox)}">${iconBodyFor(icon.body, surfaceAppearance)}</svg>` +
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
  const svg = squircleTile(escape(palette.background), glyph)
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
  urls.set(key, url)
  return url
}

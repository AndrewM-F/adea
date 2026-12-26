// Curated full-colour icon set for AI harnesses, TUIs, and CLIs, extracted from
// `@iconify-json/thesvg-color` (MIT), and our own glyph tiles for TUIs with no logo (Lucide, ISC),
// loaded on demand so they stay out of the startup bundle.
// Regenerate with `bun packages/dev-view/scripts/generate-app-icons.ts`.
import appGlyphs from './app-icons/app-glyphs.json'
import glyphPaths from './app-icons/glyph-paths.json'
import { decodeSvgBody } from './app-icons/svg-body-codec'
import shared from './app-icons/shared-icons.json'
import subset from './app-icons/thesvg-subset.json'
import type { ColorSvgIcon, GlyphNode, GlyphTile, TileAppearance } from './harness-tile'

type Spec = string | Readonly<{ light: string; dark: string }>
type RawEntry = Readonly<{ b: string; w?: number; h?: number; l?: number; t?: number }>

const common: Readonly<Record<string, RawEntry>> = shared
const data = subset as Readonly<{
  catalog: Readonly<Record<string, Spec>>
  icons: Readonly<Record<string, RawEntry>>
}>

/** Full-colour SVG icon for `appId` in the given appearance, or undefined if not in the subset. */
export function thesvgColorIcon(
  appId: string,
  appearance: TileAppearance
): ColorSvgIcon | undefined {
  const spec = Object.hasOwn(data.catalog, appId) ? data.catalog[appId] : undefined
  if (!spec) return undefined
  const slug = typeof spec === 'string' ? spec : spec[appearance]
  const entry = data.icons[slug] ?? common[slug]
  if (!entry) return undefined
  const left = entry.l ?? 0
  const top = entry.t ?? 0
  const width = entry.w ?? 24
  const height = entry.h ?? 24
  return {
    viewBox: `${left} ${top} ${width} ${height}`,
    body: decodeSvgBody(entry.b),
  }
}

type GlyphSpec = Readonly<{ glyph: string; color: string; mark?: string }>
const glyphApps = appGlyphs as Readonly<Record<string, GlyphSpec>>
const glyphShapes = glyphPaths as unknown as Readonly<Record<string, readonly GlyphNode[]>>

/** Our own tile for a TUI with no logo of its own (a Lucide glyph on its colour), if it has one. */
export function appGlyphTile(appId: string): GlyphTile | undefined {
  const spec = Object.hasOwn(glyphApps, appId) ? glyphApps[appId] : undefined
  const nodes = spec && Object.hasOwn(glyphShapes, spec.glyph) ? glyphShapes[spec.glyph] : undefined
  if (!spec || !nodes) return undefined
  return { nodes, background: spec.color, ...(spec.mark ? { mark: spec.mark } : {}) }
}

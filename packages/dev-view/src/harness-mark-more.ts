// Curated full-colour icon set for AI harnesses, TUIs, and CLIs, extracted from
// `@iconify-json/thesvg-color` (MIT), and our own glyph tiles for TUIs with no logo (Lucide, ISC),
// loaded on demand so they stay out of the startup bundle.
// Regenerate with `bun packages/dev-view/scripts/generate-app-icons.ts`.
import appGlyphs from './app-icons/app-glyphs.json'
import glyphPaths from './app-icons/glyph-paths.json'
import { catalogIcon } from './app-icons/color-icon'
import subset from './app-icons/thesvg-subset.json'
import type { ColorSvgIcon, GlyphNode, GlyphTile, TileAppearance } from './harness-tile'

/** Full-colour SVG icon for `appId` in the given appearance, or undefined if not in the subset. */
export function thesvgColorIcon(
  appId: string,
  appearance: TileAppearance
): ColorSvgIcon | undefined {
  return catalogIcon(subset, appId, appearance)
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

// Curated full-colour icon set for AI harnesses, TUIs, and CLIs, extracted from
// `@iconify-json/thesvg-color` (MIT) and loaded on demand so it stays out of the startup bundle.
// Regenerate with `bun packages/dev-view/scripts/generate-app-icons.ts`.
import subset from './app-icons/thesvg-subset.json'
import type { ColorSvgIcon, TileAppearance } from './harness-tile'

type Spec = string | Readonly<{ light: string; dark: string }>
type RawEntry = Readonly<{ b: string; w?: number; h?: number; l?: number; t?: number }>

const data = subset as Readonly<{
  catalog: Readonly<Record<string, Spec>>
  icons: Readonly<Record<string, RawEntry>>
}>

/** Full-colour SVG icon for `appId` in the given appearance, or undefined if not in the subset. */
export function thesvgColorIcon(
  appId: string,
  appearance: TileAppearance
): ColorSvgIcon | undefined {
  const spec = data.catalog[appId]
  if (!spec) return undefined
  const slug = typeof spec === 'string' ? spec : spec[appearance]
  const entry = data.icons[slug]
  if (!entry) return undefined
  const left = entry.l ?? 0
  const top = entry.t ?? 0
  const width = entry.w ?? 24
  const height = entry.h ?? 24
  return {
    viewBox: `${left} ${top} ${width} ${height}`,
    body: entry.b,
  }
}

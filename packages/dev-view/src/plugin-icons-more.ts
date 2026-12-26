// Full-colour plugin logos from `@iconify-json/thesvg-color` (MIT), loaded only by the Plugins
// dialog. Regenerate with `bun packages/dev-view/scripts/generate-app-icons.ts`.
import { decodeSvgBody } from './app-icons/svg-body-codec'
import shared from './app-icons/shared-icons.json'
import subset from './app-icons/plugin-icons-subset.json'
import type { ColorSvgIcon, TileAppearance } from './harness-tile'

type Spec = string | Readonly<{ light: string; dark: string }>
type RawEntry = Readonly<{ b: string; w?: number; h?: number; l?: number; t?: number }>

const common: Readonly<Record<string, RawEntry>> = shared
const data = subset as Readonly<{
  catalog: Readonly<Record<string, Spec>>
  icons: Readonly<Record<string, RawEntry>>
}>

/** The pack's logo for marketplace product `productKey` in `appearance`, if the pack has it. */
export function pluginColorIcon(
  productKey: string,
  appearance: TileAppearance
): ColorSvgIcon | undefined {
  const spec = Object.hasOwn(data.catalog, productKey) ? data.catalog[productKey] : undefined
  if (!spec) return undefined
  const slug = typeof spec === 'string' ? spec : spec[appearance]
  const entry = data.icons[slug] ?? common[slug]
  if (!entry) return undefined
  return {
    viewBox: `${entry.l ?? 0} ${entry.t ?? 0} ${entry.w ?? 24} ${entry.h ?? 24}`,
    body: decodeSvgBody(entry.b),
  }
}

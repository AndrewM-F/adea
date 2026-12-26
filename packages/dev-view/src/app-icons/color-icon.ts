import type { ColorSvgIcon, TileAppearance } from '../harness-tile'
import shared from './shared-icons.json'
import { decodeSvgBody } from './svg-body-codec'

type Spec = string | Readonly<{ light: string; dark: string }>
type RawEntry = Readonly<{ b: string; w?: number; h?: number; l?: number; t?: number }>
type Catalog = Readonly<{
  catalog: Readonly<Record<string, Spec>>
  icons: Readonly<Record<string, RawEntry>>
}>

const common: Readonly<Record<string, RawEntry>> = shared
// Only packed entries are keys, so aliases share work and arbitrary lookup misses retain nothing.
const decoded = new WeakMap<RawEntry, ColorSvgIcon>()

export function catalogIcon(
  data: Catalog,
  key: string,
  appearance: TileAppearance
): ColorSvgIcon | undefined {
  const spec = Object.hasOwn(data.catalog, key) ? data.catalog[key] : undefined
  if (!spec) return undefined
  const slug = typeof spec === 'string' ? spec : spec[appearance]
  const entry = data.icons[slug] ?? common[slug]
  if (!entry) return undefined
  let icon = decoded.get(entry)
  if (!icon) {
    icon = {
      viewBox: `${entry.l ?? 0} ${entry.t ?? 0} ${entry.w ?? 24} ${entry.h ?? 24}`,
      body: decodeSvgBody(entry.b),
    }
    decoded.set(entry, icon)
  }
  return { viewBox: icon.viewBox, body: icon.body }
}

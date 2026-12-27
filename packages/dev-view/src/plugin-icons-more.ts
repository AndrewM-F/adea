// Full-colour plugin logos from `@iconify-json/thesvg-color` (MIT), loaded only by the Plugins
// dialog. Regenerate with `bun packages/dev-view/scripts/generate-app-icons.ts`.
import { catalogIcon } from './app-icons/color-icon'
import subset from './app-icons/plugin-icons-subset.json'
import type { ColorSvgIcon, TileAppearance } from './harness-tile'

/** The pack's logo for marketplace product `productKey` in `appearance`, if the pack has it. */
export function pluginColorIcon(
  productKey: string,
  appearance: TileAppearance
): ColorSvgIcon | undefined {
  return catalogIcon(subset, productKey, appearance)
}

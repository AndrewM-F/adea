// The Dock and desktop icon colourway (https://gitlab.com/adea-ai/design-system/brand). The
// packaged bundle's own icon is the white colourway (`icon.iconset`); the user
// can pick white, violet or black in Settings, and the pick is persisted in the
// workspace preferences next to `windowOpacity`. The web mirrors the pick here
// through `desktop_app_icon_apply`, and the shell re-applies it at boot.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
// The colourway list, its default and its guard are the app UI's; the shell adds only the
// persisted pick and the native applier.
import {
  appIconVariants as APP_ICON_VARIANTS,
  defaultAppIcon as DEFAULT_APP_ICON,
  isAppIconVariant,
  type AppIconVariant,
} from '../../../../packages/ui/src/lib/app-icon'

export { APP_ICON_VARIANTS, isAppIconVariant, type AppIconVariant }

/** The persisted pick; anything missing, unreadable or unknown is the default. */
export function appIconFor(dataDir: string): AppIconVariant {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    )
    const pick = (raw as { appIcon?: unknown }).appIcon
    return isAppIconVariant(pick) ? pick : DEFAULT_APP_ICON
  } catch {
    return DEFAULT_APP_ICON
  }
}

/**
 * The pick to apply at start, or undefined when the bundle's own icon already shows it. The
 * default colourway is the packaged icon, so a default pick never touches the Dock at boot.
 */
export function appIconToApplyAtStart(dataDir: string): AppIconVariant | undefined {
  const pick = appIconFor(dataDir)
  return pick === DEFAULT_APP_ICON ? undefined : pick
}

/** The 512px PNG for a colourway, staged by `build.copy` as `Resources/app/app-icons`. */
export function appIconFile(iconsDir: string, variant: AppIconVariant): string {
  return join(iconsDir, `${variant}.png`)
}

/**
 * The image the running app hands the Dock. `setApplicationIconImage` draws the image edge to
 * edge in the tile, while a bundle's own icon sits on Apple's icon grid (the body is about 80%
 * of the canvas). The full-bleed colourway PNG therefore showed larger than every other Dock
 * icon after a pick, so the Dock gets the same art inset on that grid: a 512px canvas with a
 * 412px body, 50px clear on each side.
 */
export function dockIconFile(iconsDir: string, variant: AppIconVariant): string {
  return join(iconsDir, `dock-${variant}.png`)
}

/**
 * The native side of changing the Dock icon while the app runs. Electrobun
 * exposes `Utils.setDockIconVisible` but no setter for the icon image, so the
 * shell supplies its own (dock-icon-native.ts). Without one, or when it throws,
 * the applier reports `false` and the web says the Dock was not changed.
 */
export type NativeDockIcon = (imageFile: string) => void | Promise<void>

export function createAppIconApplier(options: {
  iconsDir: string
  platform: string
  native?: NativeDockIcon
}): (variant: AppIconVariant) => Promise<boolean> {
  return async (variant) => {
    if (options.platform !== 'darwin' || !options.native) return false
    try {
      await options.native(dockIconFile(options.iconsDir, variant))
      return true
    } catch {
      return false
    }
  }
}

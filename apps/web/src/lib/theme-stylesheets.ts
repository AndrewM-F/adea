declare const __ADEA_THEME_STYLESHEET_HREF__: string | undefined

/**
 * The themes whose `[data-theme]` rules globals.css imports (`@adea-ai/ui/themes/<id>.css`):
 * the default pair, painted on the first frame with no second request.
 */
export const BUNDLED_THEME_IDS = ['adea-light', 'adea-dark'] as const

/**
 * Where every other catalogue theme's own sheet is served (start/theme-stylesheets.ts), for the
 * boot script and the theme provider. Every Vite config the app builds with defines the
 * template; a context without it (a unit test) passes nothing and loads no sheet.
 */
export const THEME_STYLESHEETS: { stylesheetHref?: string; stylesheetBundled?: readonly string[] } =
  typeof __ADEA_THEME_STYLESHEET_HREF__ === 'string'
    ? { stylesheetHref: __ADEA_THEME_STYLESHEET_HREF__, stylesheetBundled: BUNDLED_THEME_IDS }
    : {}

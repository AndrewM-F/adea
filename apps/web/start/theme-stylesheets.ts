import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Plugin } from 'vite'

/**
 * The hosted palette needs to beat the boot sheet's :root/.dark defaults even when the
 * render-blocking link comes first. A type selector breaks that tie without beating
 * .dark[data-accent]. Light palettes restate their accent rules at the same specificity;
 * scope those overrides so a sheet left loaded cannot affect another theme.
 */
function hostedThemeStylesheet(id: string, source: string): string {
  return source
    .replace(/^\[data-theme=/gm, 'html$&')
    .replace(/^\[data-accent=/gm, `html:where([data-theme='${id}'])$&`)
}

/** The catalogue palettes, scoped to the document for the hosted asset. */
export function themeStylesheetSources(): ReadonlyMap<string, string> {
  const require = createRequire(import.meta.url)
  const directory = join(dirname(require.resolve('@adea-ai/ui/package.json')), 'src/styles/themes')
  const files = readdirSync(directory)
    .filter((file) => file.endsWith('.css'))
    .toSorted()
  return new Map(
    files.map((file) => {
      const id = file.slice(0, -'.css'.length)
      return [id, hostedThemeStylesheet(id, readFileSync(join(directory, file), 'utf8'))]
    })
  )
}

/**
 * The directory the sheets are served from: named for their content, so the web host can cache
 * it `immutable` and a UI release that changes a theme lands under a new name.
 */
export function themeStylesheetBase(sources: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256')
  for (const [id, source] of sources) hash.update(id).update('\0').update(source).update('\0')
  return `/themes/${hash.digest('hex').slice(0, 12)}/`
}

/**
 * Serves each catalogue theme's stylesheet on its own, so the boot stylesheet carries only the
 * default pair (globals.css) instead of all of `theme-variants.css`. The boot script links the
 * stored theme's sheet before first paint and the provider loads a theme picked later; both read
 * the URL template from `__ADEA_THEME_STYLESHEET_HREF__` (src/lib/theme-stylesheets.ts).
 *
 * The build writes the files next to the client output (outside `start-assets/` and the desktop
 * `assets/`, whose names Vite hashes per file); the dev server answers them from the package.
 */
export function themeStylesheets(): Plugin {
  const sources = themeStylesheetSources()
  const base = themeStylesheetBase(sources)
  return {
    name: 'adea-theme-stylesheets',
    config: () => ({
      define: { __ADEA_THEME_STYLESHEET_HREF__: JSON.stringify(`${base}{id}.css`) },
    }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0] ?? ''
        const id = path.startsWith(base) && path.endsWith('.css') ? path.slice(base.length, -4) : ''
        const source = sources.get(id)
        if (source === undefined) return next()
        response.setHeader('content-type', 'text/css; charset=utf-8')
        response.setHeader('cache-control', 'no-cache')
        response.end(source)
      })
    },
    generateBundle() {
      if (this.environment.name !== 'client') return
      for (const [id, source] of sources)
        this.emitFile({ type: 'asset', fileName: `${base.slice(1)}${id}.css`, source })
    },
  }
}

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { BUNDLED_THEME_IDS } from '../src/lib/theme-stylesheets'
import { themeStylesheetBase, themeStylesheetSources } from '../start/theme-stylesheets'

const globals = readFileSync(new URL('../src/start/globals.css', import.meta.url), 'utf8')
const rootRoute = readFileSync(new URL('../src/start/routes/__root.tsx', import.meta.url), 'utf8')

describe('per-theme stylesheets', () => {
  test('the boot stylesheet carries the bundled default pair, not every theme', () => {
    const themeImports = [...globals.matchAll(/@import '@adea-ai\/ui\/themes\/([\w-]+)\.css';/g)]
    expect(themeImports.map((match) => match[1])).toEqual([...BUNDLED_THEME_IDS])
    expect(globals).not.toContain('theme-variants.css')
  })

  test('every catalogue theme, the bundled pair included, has a sheet to serve', () => {
    const sources = themeStylesheetSources()
    for (const id of BUNDLED_THEME_IDS) expect(sources.has(id)).toBe(true)
    expect(sources.size).toBeGreaterThan(BUNDLED_THEME_IDS.length)
    for (const [id, source] of sources) expect(source).toContain(`html[data-theme='${id}']`)
    expect(sources.get('catppuccin-latte')).toContain(
      "html:where([data-theme='catppuccin-latte'])[data-accent='violet']"
    )
  })

  test('the theme bootstrap is emitted inside the document head', () => {
    const bootstrap = rootRoute.indexOf('<ThemeScript ')
    expect(bootstrap).toBeGreaterThan(rootRoute.indexOf('<HeadContent />'))
    expect(bootstrap).toBeLessThan(rootRoute.indexOf('</head>'))
  })

  test("the desktop's colour scheme is answered before the theme bootstrap reads it", () => {
    const scheme = rootRoute.indexOf('<script innerHTML={desktopColorSchemeScript} />')
    expect(scheme).toBeGreaterThan(rootRoute.indexOf('<HeadContent />'))
    expect(scheme).toBeLessThan(rootRoute.indexOf('<ThemeScript '))
  })

  test('the served directory is named for the sheets it holds', () => {
    const sources = themeStylesheetSources()
    const base = themeStylesheetBase(sources)
    expect(base).toMatch(/^\/themes\/[0-9a-f]{12}\/$/)
    expect(themeStylesheetBase(new Map(sources))).toBe(base)
    const [[id, source]] = sources
    expect(themeStylesheetBase(new Map([...sources, [id, `${source}\n`]]))).not.toBe(base)
  })
})

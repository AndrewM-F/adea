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
    for (const source of sources.values()) expect(source).toContain('[data-theme=')
  })

  test('the served directory is named for the sheets it holds', () => {
    const sources = themeStylesheetSources()
    const base = themeStylesheetBase(sources)
    expect(base).toMatch(/^\/themes\/[0-9a-f]{12}\/$/)
    expect(themeStylesheetBase(new Map(sources))).toBe(base)
    const [[id, source]] = sources
    expect(themeStylesheetBase(new Map([...sources, [id, `${source}\n`]]))).not.toBe(base)
  })

  test('the theme script runs from the route head, after the boot stylesheet', () => {
    // A route head script is emitted after the stylesheet links, so the sheet it appends still
    // blocks the first frame and comes after theme.css. From <body> the first frames painted
    // the default palette; as a child of Document's <head> theme.css won over the theme.
    expect(rootRoute).toContain('scripts: [{ children: appearanceThemeScript(THEME_STYLESHEETS) }]')
    expect(rootRoute).not.toContain('<ThemeScript')
  })
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, '../src/styles/conventional-workspace.css'), 'utf8')
// The rule whose selector is exactly `selector`, at the start of a line: a compound selector that
// ends in it (`.workspace-app-library__body > .workspace-app-library__grid`) is another rule.
const rule = (selector: string) => {
  const start = css.indexOf(`\n${selector} {`)
  expect(start).toBeGreaterThan(-1)
  return css.slice(start, css.indexOf('}', start))
}

describe('App Library layout', () => {
  test('the tile grid is fluid across the full page width', () => {
    const grid = rule('.workspace-app-library__grid')
    // The tile's least width follows the text size, and never passes a narrow page's own width.
    expect(grid.replaceAll(/\s+/g, ' ')).toContain(
      'repeat( auto-fill, minmax(min(100%, calc(8.5rem * var(--font-ui-scale, 1))), 1fr) )'
    )
    // A width cap made the tiles wrap early on wide windows.
    expect(grid).not.toContain('max-width')
    expect(rule('.workspace-app-library')).not.toContain('max-width')
  })

  test('a long app name ends in an ellipsis instead of being cut at both ends', () => {
    const name = rule('.workspace-app-library__tile-name')
    expect(name).toContain('text-overflow: ellipsis')
    // text-overflow does nothing for the text of a flex or grid box.
    expect(name).not.toMatch(/display: (?:inline-)?(?:flex|grid)/)
  })

  test('the footer holds the reorder hint and plugins note on one wrapping row', () => {
    const footer = rule('.workspace-app-library__footer')
    expect(footer).not.toContain('max-width')
    expect(footer).not.toContain('flex-direction: column')
    expect(footer).toContain('flex-wrap: wrap')
    expect(footer).toContain('justify-content: space-between')
    const note = rule('.workspace-app-library__footer-note')
    expect(note).toContain('margin-inline-start: auto')
    expect(note).toContain('text-align: end')
  })

  test('on a narrow page the header does not wrap its column, which cut off the search field', () => {
    const narrow = css.slice(css.indexOf('@media (max-width: 48rem) {\n  .workspace-app-library {'))
    expect(narrow).toContain('.workspace-app-library__header {\n    flex-flow: column nowrap;')
  })
})

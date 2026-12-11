// Empty, unavailable and "no matches" states fill what is left of their pane and sit centred on both
// axes (Andrew, Dec 11), wrapping long text instead of running past the pane.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const styles = join(import.meta.dir, '../../ui/src/styles')
const rule = (css: string, selector: string) => {
  const start = css.indexOf(`\n${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('}', start))
}

describe('empty states fill their pane, centred', () => {
  test('a Dev pane empty state', () => {
    const state = rule(readFileSync(join(styles, 'dev-view.css'), 'utf8'), '.dev-empty-state')
    expect(state).toContain('flex: 1 1 auto')
    expect(state).toContain('place-content: center')
    expect(state).toContain('min-width: 0')
    expect(state).toContain('overflow-wrap: anywhere')
  })

  test('the App Library with nothing to show', () => {
    const css = readFileSync(join(styles, 'conventional-workspace.css'), 'utf8')
    expect(rule(css, '.workspace-app-library__body')).toContain('flex-direction: column')
    const empty = rule(css, '.workspace-app-library__empty')
    expect(empty).toContain('flex: 1 1 auto')
    expect(empty).toContain('place-content: center')
  })
})

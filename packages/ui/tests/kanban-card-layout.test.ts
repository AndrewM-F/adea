import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, '../src/styles/conventional-workspace.css'), 'utf8')
const board = readFileSync(join(import.meta.dir, '../../workspace-ui/src/task-board.tsx'), 'utf8')
const rule = (selector: string) => {
  const start = css.indexOf(`${selector} {`)
  expect(start).toBeGreaterThan(-1)
  return css.slice(start, css.indexOf('}', start))
}

describe('Kanban card layout', () => {
  test('the card body holds every row to the card width', () => {
    // An `auto` grid track grew to the widest line and pushed the badge and Start past the edge;
    // `grid-cols-1` is one `minmax(0, 1fr)` track.
    expect(board).toContain('<BoardCardBody class="grid-cols-1">')
  })

  test('the title wraps and the priority badge keeps its size inside the header', () => {
    const title = rule(".conventional-kanban-card__header > [data-slot='board-card-trigger']")
    expect(title).toContain('white-space: normal')
    expect(title).toContain('-webkit-line-clamp: 3')
    expect(rule('.conventional-kanban-card__header')).toContain('min-width: 0')
    expect(board).toMatch(/<Badge\s+variant=\{priority\(\)\.badge\}\s+class="shrink-0"/)
  })

  test('tags and the footer wrap so Start stays inside a narrow card', () => {
    expect(rule('.conventional-kanban-card__tags')).toContain('flex-wrap: wrap')
    const footer = rule('.conventional-kanban-card__footer')
    expect(footer).toContain('flex-wrap: wrap')
    expect(footer).toContain('min-width: 0')
    expect(rule('.conventional-kanban-card__assignee')).toContain('flex: 1 1 auto')
  })

  test('a blocked run note reads in the warning text tone, not the on-fill foreground', () => {
    const blocked = rule(".conventional-kanban-card__run[data-tone='blocked']")
    expect(blocked).toContain('color: var(--warning,')
    expect(blocked).not.toContain('--warning-foreground')
  })
})

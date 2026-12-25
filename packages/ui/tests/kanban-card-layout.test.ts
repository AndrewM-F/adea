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

test('sidebar conversations scrolled out of view are not restyled by a dialog', () => {
  const row = rule('.conventional-conversation-row')
  expect(row).toContain('content-visibility: auto')
  expect(row).toContain('contain-intrinsic-block-size: auto ')
})

describe('Kanban card layout', () => {
  test('the card body holds every row to the card width', () => {
    // An `auto` grid track grew to the widest line and pushed the badge and Start past the edge;
    // `grid-cols-1` is one `minmax(0, 1fr)` track.
    expect(board).toContain('<BoardCardBody class="grid-cols-1">')
  })

  test('the title keeps one line to itself and the priority badge leads the tags', () => {
    // BoardCardTrigger truncates on its own; no rule may wrap it again.
    expect(css).not.toContain("[data-slot='board-card-trigger']")
    expect(board).toMatch(/<BoardCardTrigger[^{]*title=\{task\(\)\.title\}/)
    const tags = board.slice(board.indexOf('class="conventional-kanban-card__tags"'))
    expect(tags.indexOf('priority().badge')).toBeGreaterThan(-1)
    expect(tags.indexOf('priority().badge')).toBeLessThan(tags.indexOf('kind().badge'))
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

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('New terminal session card (Andrew, Dec 11)', () => {
  const css = read('../src/terminal/terminal-pane.css')
  const tsx = read('../src/terminal/session-tips.tsx')

  test('each shortcut name and its keys share one row element', () => {
    expect(tsx).toContain('<div class="dev-terminal-session-tips__key">')
    expect(css).not.toContain('repeat(auto-fill, minmax(14rem, 1fr))')
  })

  test('two content-sized columns, left aligned, one column when narrow', () => {
    const keys = css.match(/\.dev-terminal-session-tips__keys \{[^}]*\}/)?.[0] ?? ''
    expect(keys).toContain('max-content')
    expect(keys).toContain('justify-content: start')
    expect(css).toMatch(/\.dev-terminal-session-tips__key \{[^}]*grid-template-columns: subgrid/)
    expect(css).toContain('@container (max-width: 30rem)')
  })
})

test('a floating pane moves with the grab cursor tiled panes use', () => {
  const tsx = read('../src/layout/floating-pane.tsx')
  expect(tsx).toContain('cursor-grab')
  expect(tsx).toContain('data-[dragging]:cursor-grabbing')
  expect(tsx).toContain("toggleAttribute('data-dragging', true)")
})

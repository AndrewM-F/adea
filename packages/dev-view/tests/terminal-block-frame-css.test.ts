// Block frames and the scrollbar in the Adea-view terminal. xterm stacks every decoration, the
// "bottom" layer included, above the WebGL canvas that draws the text, so a frame filled with an
// opaque surface hides the output it frames. A failed command showed red rows and no text.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, '../src/terminal/terminal-pane.css'), 'utf8')
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('}', start))
}

describe('terminal block frames', () => {
  test.each([
    [".dev-terminal-pane .dev-terminal-block-frame[data-exit='error']"],
    [".dev-terminal-pane .dev-terminal-block-frame[data-selected='true']"],
  ])('%s is a tint the output shows through', (selector) => {
    const background = /background:\s*([^;]+);/.exec(rule(selector))?.[1] ?? ''
    expect(background).toMatch(/^color-mix\(in oklch, var\(--[\w-]+\) \d+%, transparent\)$/)
  })

  test('no frame is filled with an opaque subtle surface', () => {
    expect(css).not.toMatch(/block-frame[^{]*\{[^}]*background:\s*var\(--[\w-]+-subtle\)/)
  })
})

describe('terminal scrollbar', () => {
  test('the slider is the app-wide 4px pill in muted colours', () => {
    const slider = rule(
      '.dev-terminal-pane .xterm .xterm-scrollable-element > .scrollbar.vertical > .slider'
    )
    expect(slider).toContain('border-inline: 5px solid transparent')
    expect(slider).toContain('border-radius: 9999px')
    expect(slider).toContain('background: var(--muted)')
    expect(slider).toContain('background-clip: padding-box')
  })
})

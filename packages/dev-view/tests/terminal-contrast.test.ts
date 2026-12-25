// Terminal text must read at 4.5:1 in every theme (WCAG 1.4.3): what programs print, through xterm's
// own contrast repair, and the command input's draft, placeholder and inline suggestion.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contrastRatio } from '@adea-ai/ui/lib/accent-roles'
import { builtinThemes, themeCssVariables, tokensAsHex } from '@adea-ai/ui/lib/themes'

const source = (file: string) =>
  readFileSync(join(import.meta.dir, '../src/terminal', file), 'utf8')
const css = source('terminal-pane.css')
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`)
  expect(start).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('}', start))
}

test.each(['terminal-pane.tsx', 'remote-terminal-view.tsx'])('%s repairs printed text', (file) => {
  expect(source(file)).toMatch(/new Terminal\(\{[^}]*\bminimumContrastRatio: 4\.5\b/)
})

test('muted text in the command input reads on its surface in every theme', () => {
  const surface = /background: var\((--[\w-]+)/.exec(
    rule('.dev-terminal-command-input textarea')
  )?.[1]
  const suggestion = rule('.dev-terminal-command-ghost-suggestion')
  expect(suggestion).toContain('color: var(--muted-foreground)')
  expect(suggestion).not.toContain('opacity')
  for (const theme of builtinThemes) {
    const tokens = tokensAsHex(themeCssVariables(theme))
    expect(
      contrastRatio(tokens['--muted-foreground']!, tokens[surface!]!),
      `${theme.id} on ${surface}`
    ).toBeGreaterThanOrEqual(4.5)
  }
})

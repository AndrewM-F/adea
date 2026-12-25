// Diff text must read at 4.5:1 in every theme (WCAG 1.4.3). The themes hold the status colours to
// that on the page background only, and muted text on the plain surfaces only, never on a tint.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contrastRatio } from '@adea-ai/ui/lib/accent-roles'
import { builtinThemes, themeCssVariables, tokensAsHex } from '@adea-ai/ui/lib/themes'

const source = (file: string) =>
  readFileSync(join(import.meta.dir, '../src', file), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//g, '')

/** The declarations of the last rule whose selector list ends in `selector`. */
function rule(css: string, selector: string): string {
  const start = css.lastIndexOf(`${selector} {`)
  expect(start, selector).toBeGreaterThanOrEqual(0)
  return css.slice(start, css.indexOf('}', start))
}

const token = (declarations: string, property: string) =>
  new RegExp(`[\\s;]${property}: var\\((--[\\w-]+)`).exec(declarations)?.[1]

function expectReadable(text: string | undefined, surface: string | undefined) {
  for (const theme of builtinThemes) {
    const tokens = tokensAsHex(themeCssVariables(theme))
    // The two diff roles are aliases in the library's base sheet.
    const alias: Record<string, string> = {
      '--diff-add-foreground': '--success-text',
      '--diff-delete-foreground': '--destructive-text',
    }
    const name = alias[text!] ?? text!
    expect(
      contrastRatio(tokens[name]!, tokens[surface!]!),
      `${theme.id}: ${name} on ${surface}`
    ).toBeGreaterThanOrEqual(4.5)
  }
}

test('added, deleted and meta lines read in the Git pane’s diff, marked or not', () => {
  const css = source('files/files-pane.css')
  const surface = token(rule(css, '\n.dev-sc__diff'), 'background')
  for (const kind of ['add', 'delete', 'meta'])
    expectReadable(token(rule(css, `.dev-sc__diff-line--${kind}`), 'color'), surface)
  expect(rule(css, '.dev-sc__diff-line--marked')).not.toContain('background')
})

test('a changed file’s folder reads on the selected row', () => {
  const css = source('files/files-pane.css')
  const surface = token(rule(css, '.dev-sc__row[data-selected]'), 'background')
  const folder = rule(css, ':is(:hover, :focus-within, [data-selected]) .dev-sc__row-dir')
  expectReadable(token(folder, 'color'), surface)
})

test('line numbers and markers read on the tints of a pull request’s diff', () => {
  const css = source('source-control-app/source-control-app.css')
  const text = token(
    rule(css, ':is(.dev-scm-diff__cell--add, .dev-scm-diff__cell--delete)'),
    'color'
  )
  expectReadable(text, '--success-subtle')
  expectReadable(text, '--destructive-subtle')
  // A hunk line takes the page's own text colour.
  expect(token(rule(css, '.dev-scm-diff__line--hunk'), 'color')).toBeUndefined()
})

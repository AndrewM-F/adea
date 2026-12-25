// A closed Worktree session's tab is muted, but how it ran and its agent are said only by its
// icons, which must keep 3:1 (WCAG 1.4.11) in every theme.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contrastRatio } from '@adea-ai/ui/lib/accent-roles'
import { builtinThemes, themeCssVariables, tokensAsHex } from '@adea-ai/ui/lib/themes'

const css = readFileSync(join(import.meta.dir, '../../ui/src/styles/dev-view.css'), 'utf8')

const channels = (hex: string) =>
  [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16))
const asHex = (values: readonly number[]) =>
  `#${values.map((value) => Math.round(value).toString(16).padStart(2, '0')).join('')}`

/** `color` as the stylesheet draws it: turned grey, then laid over `surface`. */
function drawn(color: string, surface: string, opacity: number): string {
  const [red = 0, green = 0, blue = 0] = channels(color)
  const grey = 0.2126 * red + 0.7152 * green + 0.0722 * blue
  return asHex(channels(surface).map((value) => grey * opacity + value * (1 - opacity)))
}

test("a closed tab's icons stand out in every theme", () => {
  const rule = /> :not\(\[data-dev-session-tab-label\]\) \{([^}]*)\}/.exec(css)?.[1]
  expect(rule).toContain('grayscale(1)')
  const opacity = Number(/opacity: ([\d.]+)/.exec(rule!)?.[1] ?? 1)
  for (const theme of builtinThemes) {
    const tokens = tokensAsHex(themeCssVariables(theme))
    const surface = tokens['--background']!
    // The icons' outlines are drawn in the theme's text colour.
    expect(
      contrastRatio(drawn(tokens['--foreground']!, surface, opacity), surface),
      theme.id
    ).toBeGreaterThanOrEqual(3)
  }
})

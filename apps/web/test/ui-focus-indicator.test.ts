import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { controlInteractive } from '@adea-ai/ui/lib/variants'

// The Nov 27 live cert (row 12) measured the shared Button's focus cue as a 3px box-shadow
// in `primary-subtle` (a 10% tint) under `outline-none`: below the 3:1 floor of WCAG 2.4.7 /
// 1.4.11. @adea-ai/ui 0.162.15 draws a solid 2px `--ring` outline instead, through the
// `focus-outline` utility its base.css defines and globals.css imports.
describe('shared control focus indicator', () => {
  test('controls draw the solid focus outline, not the subtle halo', () => {
    expect(controlInteractive).toContain('focus-visible:focus-outline')
    expect(controlInteractive).not.toContain('ring-primary-subtle')
    expect(controlInteractive).not.toContain('focus-visible:ring-3')
  })

  test('the imported base layer defines the outline utility on the ring colour', () => {
    const base = readFileSync(fileURLToPath(import.meta.resolve('@adea-ai/ui/base.css')), 'utf8')
    const utility = /@utility focus-outline \{([^}]*)\}/.exec(base)?.[1] ?? ''
    expect(utility).toContain('outline: 2px solid var(--color-ring)')
    const globals = readFileSync(new URL('../src/start/globals.css', import.meta.url), 'utf8')
    expect(globals).toContain("@import '@adea-ai/ui/base.css';")
  })
})

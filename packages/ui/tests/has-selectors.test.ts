import { describe, expect, test } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../../..')
const sheets = [
  ...new Glob('packages/ui/src/styles/*.css').scanSync(root),
  'apps/web/src/start/globals.css',
].map((path) => ({
  path,
  css: readFileSync(join(root, path), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//g, ''),
}))

/**
 * Chromium keeps one invalidation set for every `:has()` in the document. An element that anchors
 * one is checked for each node inserted anywhere below it, and then everything under it that the
 * set could match is restyled. Anchored on the page or the view, that was about 6,400 elements for
 * each message that arrived. Say the state with an attribute on the element instead.
 */
const PAGE_WIDE =
  /(?:^|[\s,}>~+])(?::root|html|body|\.workspace-frame|\.workspace-contextual-utility-frame|\.conventional-workspace|\.workspace-tasks|\.workspace-scene-viewport)(?:\[[^\]]*\])*:has\(/m

describe(':has() selectors', () => {
  test.each(sheets)('$path anchors none on the page or a whole view', ({ css }) => {
    expect(css.match(PAGE_WIDE)?.[0]).toBeUndefined()
  })

  // `:has(…) > :not(.x)` names nothing the subject has, so the set must match every element.
  test.each(sheets)('$path names what a rule after :has() styles', ({ css }) => {
    const subjects = (css.match(/[^{}]+(?=\{)/g) ?? [])
      .flatMap((selectors) => selectors.split(/,(?![^(]*\))/))
      .filter((selector) => selector.includes(':has('))
      .map((selector) =>
        selector
          .trim()
          .split(/\s*[>~+]\s*(?![^(]*\))/)
          .at(-1)!
      )
    for (const subject of subjects) expect(subject).not.toMatch(/^:(?:not|first|last|nth|only)/)
  })
})

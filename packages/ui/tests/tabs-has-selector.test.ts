import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const styles = join(import.meta.dir, '../src/styles')

// The browser tests a selector from its right, so a `:has()` on a tabbed area runs for every one in
// the window, whatever stands to its left, and walks all it holds. The editor keeps every open file
// mounted in one, so each file opened made the next one slower to open.
test('no style looks inside a tabbed area with :has()', () => {
  const found = readdirSync(styles)
    .filter((name) => name.endsWith('.css'))
    .flatMap((name) =>
      Array.from(
        readFileSync(join(styles, name), 'utf8')
          .replaceAll(/\/\*[\s\S]*?\*\//g, '')
          .matchAll(/\[data-slot='tabs(?:-content)?'\][^\s{}]*:has\(/g),
        ([selector]) => `${name}: ${selector}`
      )
    )
  expect(found).toEqual([])
})

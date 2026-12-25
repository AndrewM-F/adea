import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, '../src/styles/base.css'), 'utf8')

// A row an app draws as a button had its label in the middle of the sidebar.
test('a sidebar row starts its label at the edge, also when it is a button', () => {
  expect(css.replaceAll(/\s+/g, ' ')).toContain(
    "@layer base { [data-slot='sidebar-nav-item'] { text-align: start; } }"
  )
})

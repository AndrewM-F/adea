// @lucide/solid is partly shared: an app reads the icons the host draws from the host and bundles
// any other one. Builds tests/fixtures/icons in memory with the adeaApp plugin.
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

import solid from '@solidjs/vite-plugin'
import { build, type Rolldown } from 'vite'

import { SHARED_MODULE_EXPORTS } from '../../src/shared-module-exports'
import { adeaApp } from '../../src/vite'

test('a shared icon is read from the host; another is bundled', async () => {
  expect(SHARED_MODULE_EXPORTS['@lucide/solid']).toContain('Search')
  expect(SHARED_MODULE_EXPORTS['@lucide/solid']).not.toContain('Banana')
  const output = (await build({
    root: fileURLToPath(new URL('../fixtures/icons', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    resolve: { conditions: ['solid', 'browser', 'development'] },
    plugins: [solid(), adeaApp({ entry: 'app.tsx' })],
    build: { write: false },
  })) as Rolldown.RolldownOutput[]
  const code = output
    .flatMap((result) => result.output)
    .filter((chunk) => chunk.type === 'chunk')
    .map((chunk) => chunk.code)
    .join('\n')
  expect(code).toContain('["@lucide/solid"]')
  expect(code).toMatch(/\.Search\b/)
  // Banana's own drawing is in the app; Search's is not.
  expect(code).toContain('name: "banana"')
  expect(code).not.toContain('name: "search"')
}, 60_000)

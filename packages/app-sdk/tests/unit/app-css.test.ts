// An app's CSS, Tailwind classes included, lands in its own app/main.css (built in memory).
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

import tailwind from '@tailwindcss/postcss'
import solid from '@solidjs/vite-plugin'
import { build, type Rolldown } from 'vite'

import { adeaApp } from '../../src/vite'

test('adeaApp emits app/main.css with the classes the app uses', async () => {
  const result = (await build({
    root: fileURLToPath(new URL('../fixtures/styled', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    resolve: { conditions: ['solid', 'browser', 'development'] },
    css: { postcss: { plugins: [tailwind()] } },
    plugins: [solid(), adeaApp({ entry: 'app.tsx' })],
    build: { write: false },
  })) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[]
  const output = (Array.isArray(result) ? result[0]! : result).output
  const names = output.map((file) => file.fileName).toSorted()
  expect(names).toEqual(['main.css', 'main.js'])
  const css = output.find((file) => file.fileName === 'main.css') as Rolldown.OutputAsset
  const text = String(css.source)
  expect(text).toMatch(/rebeccapurple|#639/)
  expect(text).toContain('.flex')
  expect(text).toContain('.gap-3')
  // Only what the app uses: no preflight, no unused utilities.
  expect(text).not.toContain('.grid')
  expect(text).not.toMatch(/box-sizing:\s*border-box/)
}, 60_000)

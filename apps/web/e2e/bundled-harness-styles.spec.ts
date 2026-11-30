import { expect, test } from './support/fixtures'
import { resolve } from 'node:path'

import { buildHarnesses } from './helpers/bundled-harness-server'

test('successive app harness builds each include the complete stylesheet', async () => {
  test.setTimeout(60_000)
  const entry = resolve('apps/web/e2e/helpers/workspace-settings-harness-app.tsx')
  const compile = async () => {
    const built = await buildHarnesses({ settings: entry }, { app: true })
    try {
      const module = built.modules.get('settings')!
      return module.css.map((path) => built.file(path)!.body.toString()).join('\n')
    } finally {
      built.dispose()
    }
  }
  const first = await compile()
  const second = await compile()
  expect(first.length).toBeGreaterThan(10_000)
  expect(first).toContain('.fixed')
  expect(second).toBe(first)
})

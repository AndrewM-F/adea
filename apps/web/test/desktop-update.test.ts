import { afterEach, expect, test } from 'bun:test'

import { createDesktopUpdateAdapter } from '../src/lib/desktop-update'

const scope = globalThis as { window?: unknown }
const before = scope.window
afterEach(() => {
  if (before === undefined) delete scope.window
  else scope.window = before
})

const status = (extra: object) => ({
  current_version: '1.0.0',
  available_version: '1.1.0',
  release_date: null,
  release_notes: null,
  changelog: '',
  github_url: 'https://github.com/adea-ai/adea/releases',
  phase: 'failed',
  downloaded_bytes: 0,
  total_bytes: null,
  error: 'ADEA 1.1.0 cannot open your agent data.',
  restart_required: false,
  ...extra,
})

test('a version the shell holds reaches the dialog as held; any other failure does not', async () => {
  let answer: object = status({ held: true })
  scope.window = { __adeaDesktop: { invoke: async () => answer } }
  const adapter = createDesktopUpdateAdapter()
  expect(await adapter.getStatus()).toMatchObject({ phase: 'failed', held: true })
  expect(await adapter.check()).toMatchObject({ phase: 'failed', held: true })
  answer = status({ error: 'No connection.' })
  expect(await adapter.getStatus()).not.toHaveProperty('held')
  answer = status({ phase: 'available', error: null })
  expect(await adapter.check()).not.toHaveProperty('held')
})

// The document a downloaded app's view runs in: what it holds before the app's own styles load.
import { expect, test } from 'bun:test'

import { frameResponse } from './frame'

test("ADEA's colours have the names Tailwind gives them, for the app's own styles", async () => {
  const page = await frameResponse({
    origin: 'http://127.0.0.1:1',
    base: '/__apps/dev.example.notes/1.0.0/',
    grants: [],
  }).text()
  const theme = /@layer theme\{:where\(:root\)\{([^}]*)\}\}/.exec(page)?.[1]?.split(';') ?? []
  for (const name of [
    'border',
    'background',
    'muted-foreground',
    'destructive',
    'warning-subtle',
    'primary-hover',
    'surface-raised',
  ])
    expect(theme).toContain(`--color-${name}:var(--${name})`)
})

test('a screen reader is told the language of ADEA’s own words in the frame', async () => {
  const page = await frameResponse({ origin: 'http://127.0.0.1:1', base: '/', grants: [] }).text()
  expect(page).toContain('<html lang="en">')
})

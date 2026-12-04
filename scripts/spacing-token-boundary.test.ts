import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BASELINE_PATH,
  compareToBaseline,
  scanRepository,
  scanSource,
} from './check-spacing-tokens.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

// Padding, margins and gaps come from the design library's spacing tokens. The
// baseline is a per-file ceiling that can only come down; the scanner is
// exercised below so the gate cannot pass by scanning nothing.
describe('spacing token contract', () => {
  test('adds no literal spacing beyond the baseline', async () => {
    const baseline = JSON.parse(await readFile(join(root, BASELINE_PATH), 'utf8')) as Record<
      string,
      number
    >
    const counts = await scanRepository(root)
    expect(
      compareToBaseline(counts, baseline).map(
        ({ file, allowed, found }) => `${file}: ${found} (ceiling ${allowed})`
      )
    ).toEqual([])
  })

  test('flags literal spacing and accepts tokens', () => {
    expect(scanSource('.a { padding: 0.7rem 1rem; }')).toHaveLength(1)
    expect(scanSource('.a { --dev-pane-gap: 6px; }')).toHaveLength(1)
    expect(scanSource('.a { margin-block: -0.375rem; gap: 2px; }')).toHaveLength(1)
    expect(
      scanSource(
        '.a { padding: calc(var(--spacing) * 3) var(--pane-padding-inline); margin: 0; border: 1px; }'
      )
    ).toEqual([])
    expect(scanSource('/* padding: 3rem */ .a { color: red; }')).toEqual([])
  })
})

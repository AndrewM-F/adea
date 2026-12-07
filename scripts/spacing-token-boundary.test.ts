import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BASELINE_PATH,
  compareToBaseline,
  main,
  scanRepository,
  scanSource,
} from './checks/ui/check-spacing-tokens.mjs'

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

  test('the command fails on new literals, writes a baseline, then passes against it', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'spacing-tokens-'))
    try {
      // Only one scan root exists here; the missing roots are skipped, not fatal.
      await mkdir(join(scratch, 'packages/ui/src'), { recursive: true })
      await writeFile(join(scratch, 'packages/ui/src/pane.css'), '.pane { padding: 0.7rem; }\n')
      await mkdir(dirname(join(scratch, BASELINE_PATH)), { recursive: true })
      await writeFile(join(scratch, BASELINE_PATH), '{}\n')

      expect(await main(scratch, [])).toBe(1)
      expect(await main(scratch, ['--write-baseline'])).toBe(0)
      expect(JSON.parse(await readFile(join(scratch, BASELINE_PATH), 'utf8'))).toEqual({
        'packages/ui/src/pane.css': 1,
      })
      expect(await main(scratch, [])).toBe(0)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  })
})

// Check the real acceptance transform before a merge request reaches the fleet. No worker is
// generated or launched, and the source pin remains an explicit reviewed input.
import { readFileSync } from 'node:fs'
import { acceptanceEntryFrom } from '../../apps/desktop/shell/scripts/acceptance-entry.ts'

try {
  const worker = new URL('../../apps/desktop/shell/src/bun/index.ts', import.meta.url)
  acceptanceEntryFrom(readFileSync(worker, 'utf8'))
  console.log('Acceptance worker source and transform anchors match.')
} catch (error) {
  console.error('Acceptance worker check failed:', (error as Error).message)
  console.error(
    'Review the worker and exact transform in apps/desktop/shell/scripts/acceptance-entry.ts.'
  )
  process.exitCode = 1
}

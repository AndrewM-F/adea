// The sim route pins live in test/isolated/sim-effect.test.ts and run in their own process.
import { test } from 'bun:test'

import { expectIsolatedPassing } from './isolated/run-isolated'

test('sim routes keep their pinned status and body on the Effect boundary', async () => {
  await expectIsolatedPassing('sim-effect.test.ts')
}, 60_000)

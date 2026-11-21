// The telemetry route pins live in test/isolated/telemetry-effect.test.ts and run in their own process.
import { test } from 'bun:test'

import { expectIsolatedPassing } from './isolated/run-isolated'

test('telemetry routes keep their pinned status and body on the Effect boundary', async () => {
  await expectIsolatedPassing('telemetry-effect.test.ts')
}, 60_000)

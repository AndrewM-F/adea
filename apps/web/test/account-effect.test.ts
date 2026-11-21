// The account route pins live in test/isolated/account-effect.test.ts and run in their own process.
import { test } from 'bun:test'

import { expectIsolatedPassing } from './isolated/run-isolated'

test('account routes keep their pinned status and body on the Effect boundary', async () => {
  await expectIsolatedPassing('account-effect.test.ts')
}, 60_000)

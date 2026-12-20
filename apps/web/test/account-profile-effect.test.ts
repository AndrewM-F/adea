// The account profile route pins live in test/isolated/account-profile-effect.test.ts and run in
// their own process.
import { test } from 'bun:test'

import { expectIsolatedPassing } from './isolated/run-isolated'

test('account profile routes keep their status and body on the Effect boundary', async () => {
  await expectIsolatedPassing('account-profile-effect.test.ts')
}, 60_000)

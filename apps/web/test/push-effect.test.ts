// The notification route pins live in test/isolated/push-effect.test.ts and run in their own process.
import { test } from 'bun:test'

import { expectIsolatedPassing } from './isolated/run-isolated'

test('notification routes check the account and the caller on every request', async () => {
  await expectIsolatedPassing('push-effect.test.ts')
}, 60_000)

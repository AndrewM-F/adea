// Every Adea sender keeps a lead intent within the one lifetime a machine is asked to admit.
import { expect, test } from 'bun:test'

import {
  MAX_RELAY_INTENT_LIFETIME_MS,
  PI_DEVICE_RELAY_INTENT_LIFETIME_MS,
} from '../src/pi-device-relay'

test('the web hands an intent out for no longer than any sender may give one', () => {
  expect(MAX_RELAY_INTENT_LIFETIME_MS).toBe(30 * 60_000)
  expect(PI_DEVICE_RELAY_INTENT_LIFETIME_MS).toBeLessThanOrEqual(MAX_RELAY_INTENT_LIFETIME_MS)
})

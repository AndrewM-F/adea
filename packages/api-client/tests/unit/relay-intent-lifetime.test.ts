// Every Adea sender keeps a lead intent within the protocol's one lifetime a machine admits.
import { expect, test } from 'bun:test'

import { MAX_RELAY_INTENT_LIFETIME_MS } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { PI_DEVICE_RELAY_INTENT_LIFETIME_MS } from '@adea-ai/types/pi-device-relay'

test('the web hands an intent out for no longer than the protocol lets any sender give one', () => {
  expect(MAX_RELAY_INTENT_LIFETIME_MS).toBe(30 * 60_000)
  expect(PI_DEVICE_RELAY_INTENT_LIFETIME_MS).toBeLessThanOrEqual(MAX_RELAY_INTENT_LIFETIME_MS)
})

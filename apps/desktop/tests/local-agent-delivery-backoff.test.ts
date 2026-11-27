import { expect, test } from 'bun:test'
import {
  createDeliveryBackoff,
  DELIVERY_BACKOFF_MAX_MS,
  DELIVERY_BACKOFF_MIN_MS,
} from '../shell/src/local-agent/delivery-backoff'

test('a child delivery that keeps failing waits longer each time, and a success clears it', () => {
  // The 2026-11-27 Mac cert, run 6: the machine's child publication answered 503 ("Child
  // publication authority is unavailable") and every children read asked it again.
  let clock = 0
  const backoff = createDeliveryBackoff(() => clock)
  expect(backoff.ready('intent-1')).toBe(true)
  backoff.failed('intent-1')
  expect(backoff.ready('intent-1')).toBe(false)
  expect(backoff.ready('intent-2')).toBe(true)
  clock = DELIVERY_BACKOFF_MIN_MS - 1
  expect(backoff.ready('intent-1')).toBe(false)
  clock = DELIVERY_BACKOFF_MIN_MS
  expect(backoff.ready('intent-1')).toBe(true)
  backoff.failed('intent-1')
  clock += DELIVERY_BACKOFF_MIN_MS
  expect(backoff.ready('intent-1')).toBe(false)
  clock += DELIVERY_BACKOFF_MIN_MS
  expect(backoff.ready('intent-1')).toBe(true)
  for (let failure = 0; failure < 20; failure += 1) backoff.failed('intent-1')
  clock += DELIVERY_BACKOFF_MAX_MS - 1
  expect(backoff.ready('intent-1')).toBe(false)
  clock += 1
  expect(backoff.ready('intent-1')).toBe(true)
  backoff.succeeded('intent-1')
  backoff.failed('intent-1')
  clock += DELIVERY_BACKOFF_MIN_MS
  expect(backoff.ready('intent-1')).toBe(true)
})

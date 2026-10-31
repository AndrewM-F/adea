import { expect, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN, isDeviceLeadProfilePin } from '../src'

test('the built-in device lead pin is the exact Pi host Octy profile', () => {
  expect(DEVICE_LEAD_PROFILE_PIN).toEqual({
    profileId: 'prf_01K8Z0CTYEAD0000000000000A',
    profileVersion: 'pfv_01K8Z0CTYEAD0000000000000A',
  })
  expect(Object.isFrozen(DEVICE_LEAD_PROFILE_PIN)).toBe(true)
  expect(isDeviceLeadProfilePin(DEVICE_LEAD_PROFILE_PIN)).toBe(true)
})

test('only the exact id and version pair is the built-in pin', () => {
  const { profileId, profileVersion } = DEVICE_LEAD_PROFILE_PIN
  for (const pin of [
    { profileId, profileVersion: `pfv_${'1'.repeat(26)}` },
    { profileId: `prf_${'1'.repeat(26)}`, profileVersion },
    { profileId: profileId.toLowerCase(), profileVersion },
    { profileId: ` ${profileId}`, profileVersion },
    { profileId, profileVersion: `${profileVersion} ` },
  ])
    expect(isDeviceLeadProfilePin(pin)).toBe(false)
})

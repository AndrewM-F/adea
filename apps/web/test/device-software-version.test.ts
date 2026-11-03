import { describe, expect, test } from 'bun:test'

import {
  deviceSoftwareVersionSupported,
  MINIMUM_DEVICE_SOFTWARE_VERSION,
} from '../src/server/runtime-node-request'

describe('minimum device software version', () => {
  test('accepts the minimum, newer builds and dev builds of the minimum', () => {
    expect(deviceSoftwareVersionSupported(MINIMUM_DEVICE_SOFTWARE_VERSION)).toBe(true)
    expect(deviceSoftwareVersionSupported('0.113.0-dev.3')).toBe(true)
    expect(deviceSoftwareVersionSupported('v0.113.1')).toBe(true)
    expect(deviceSoftwareVersionSupported('0.200.0')).toBe(true)
    expect(deviceSoftwareVersionSupported('1.0.0')).toBe(true)
  })

  test('refuses older builds and anything unreadable', () => {
    expect(deviceSoftwareVersionSupported('0.112.9')).toBe(false)
    expect(deviceSoftwareVersionSupported('0.99.99-dev.1')).toBe(false)
    expect(deviceSoftwareVersionSupported('unknown')).toBe(false)
    expect(deviceSoftwareVersionSupported('0.113')).toBe(false)
    expect(deviceSoftwareVersionSupported('')).toBe(false)
  })

  test('compares against a named minimum', () => {
    expect(deviceSoftwareVersionSupported('2.0.0', '2.0.1')).toBe(false)
    expect(deviceSoftwareVersionSupported('2.0.1', '2.0.1')).toBe(true)
  })
})

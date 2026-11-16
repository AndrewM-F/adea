import { describe, expect, test } from 'bun:test'

import { normalizeContentSynchronizationPolicy } from '@adea-ai/types'

describe('content synchronization policy', () => {
  test('reads the pre-Adea spelling of the synchronized policy as adea_e2ee_sync', () => {
    expect(normalizeContentSynchronizationPolicy('agent_hq_e2ee_sync')).toBe('adea_e2ee_sync')
  })

  test('keeps current values and refuses anything else', () => {
    for (const value of ['local_only', 'e2e_optional', 'adea_e2ee_sync'] as const)
      expect(normalizeContentSynchronizationPolicy(value)).toBe(value)
    for (const value of [undefined, null, '', 'cloud_sync', 'ADEA_E2EE_SYNC', 1])
      expect(normalizeContentSynchronizationPolicy(value)).toBeNull()
  })
})

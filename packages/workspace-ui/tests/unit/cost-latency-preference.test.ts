import { describe, expect, test } from 'bun:test'

import {
  COST_LATENCY_PREFERENCE_STORAGE_KEY,
  readCostLatencyPreference,
  writeCostLatencyPreference,
} from '../../src/cost-latency-preference'

const memory = (initial?: string) => {
  const items = new Map<string, string>()
  if (initial !== undefined) items.set(COST_LATENCY_PREFERENCE_STORAGE_KEY, initial)
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  }
}

describe('cost and latency preference', () => {
  test('defaults to Balanced and remembers the three choices', () => {
    const storage = memory()
    expect(readCostLatencyPreference(storage)).toBe('balanced')
    for (const choice of ['cost', 'latency', 'balanced'] as const) {
      writeCostLatencyPreference(choice, storage)
      expect(readCostLatencyPreference(storage)).toBe(choice)
    }
  })

  test('ignores a stored value that is not one of the three', () => {
    for (const bad of ['fastest', '', 'COST', '{"a":1}'])
      expect(readCostLatencyPreference(memory(bad))).toBe('balanced')
  })

  test('works without storage, and when storage throws', () => {
    expect(readCostLatencyPreference(undefined)).toBe('balanced')
    const broken = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(readCostLatencyPreference(broken)).toBe('balanced')
    expect(() => writeCostLatencyPreference('cost', broken)).not.toThrow()
    expect(() => writeCostLatencyPreference('cost', undefined)).not.toThrow()
  })
})

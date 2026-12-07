// The multi-conversation chat soak's verdict (#536): flat passes, growth fails, short is never a pass.
import { describe, expect, test } from 'bun:test'

import { MIN_STEADY_SAMPLES, SOAK_LIMITS, judgeChatSoak } from './performance/chat-soak-verdict.mjs'

const MiB = 1024 * 1024

function flat(count: number, overrides: (index: number) => object = () => ({})) {
  return Array.from({ length: count }, (_, index) => ({
    heapBytes: 40 * MiB,
    rssBytes: 120 * MiB,
    diskBytes: 400_000,
    descriptors: 12,
    atBound: true,
    ...overrides(index),
  }))
}

describe('chat soak verdict', () => {
  test('a flat steady state passes and reports its growth', () => {
    const verdict = judgeChatSoak(flat(40))
    expect(verdict.status).toBe('passed')
    expect(verdict.problems).toEqual([])
    expect(verdict.steadySamples).toBe(40)
    expect(verdict.heapGrowthBytes).toBe(0)
    expect(verdict.descriptorGrowth).toBe(0)
    expect(verdict.descriptorsCounted).toBe(true)
    expect(verdict.limits).toEqual({ ...SOAK_LIMITS })
  })

  test('samples taken while the log was still filling are not the steady state', () => {
    const filling = flat(20, (index) => ({ diskBytes: index * 50_000, atBound: false }))
    const verdict = judgeChatSoak([...filling, ...flat(40)])
    expect(verdict.status).toBe('passed')
    expect(verdict.samples).toBe(60)
    expect(verdict.steadySamples).toBe(40)
  })

  test('too few samples at the bound is inconclusive, never a pass', () => {
    const verdict = judgeChatSoak([
      ...flat(30, () => ({ atBound: false })),
      ...flat(MIN_STEADY_SAMPLES * 2 - 1),
    ])
    expect(verdict.status).toBe('inconclusive')
    expect(verdict.problems[0]).toContain(`only ${MIN_STEADY_SAMPLES * 2 - 1} of`)
    expect(judgeChatSoak([]).status).toBe('inconclusive')
  })

  test('growing heap, resident set, log and descriptors each fail by name', () => {
    const verdict = judgeChatSoak(
      flat(40, (index) => ({
        heapBytes: 40 * MiB + index * MiB,
        rssBytes: 120 * MiB + index * 3 * MiB,
        diskBytes: 400_000 + index * 10_000,
        descriptors: 12 + index,
      }))
    )
    expect(verdict.status).toBe('failed')
    expect(verdict.problems).toEqual([
      'heap grew 20.0 MiB across the steady state',
      'resident set grew 60.0 MiB across the steady state',
      'the event log grew 200000 bytes across the steady state',
      '20 more open descriptors at the end than in the steady state',
    ])
  })

  test('an event journal that grows and compacts between samples is flat', () => {
    // Between compactions the journal grows to about twice its live records, then drops back.
    // Sampled against that period, one quarter can catch mostly low points and another mostly
    // high ones: their medians differ by most of the live size while the peaks do not.
    const verdict = judgeChatSoak(
      flat(40, (index) => {
        const peak = index % 5 === 0
        const lateHalf = index >= 20
        return { diskBytes: peak !== lateHalf ? 800_000 : 420_000 }
      })
    )
    expect(verdict.status).toBe('passed')
  })

  test('a single sample past a ceiling fails even when the medians are flat', () => {
    const verdict = judgeChatSoak(
      flat(40, (index) =>
        index === 25 ? { heapBytes: 600 * MiB, diskBytes: 70 * MiB, descriptors: 600 } : {}
      )
    )
    expect(verdict.problems).toEqual([
      `heap reached ${600 * MiB} bytes`,
      `the event log reached ${70 * MiB} bytes`,
      '600 descriptors were open at once',
    ])
  })

  test('a platform without a descriptor count is judged on the rest; limits can be overridden', () => {
    const verdict = judgeChatSoak(
      flat(40, (index) => ({ descriptors: null, heapBytes: 40 * MiB + index * 100_000 })),
      { heapGrowthBytes: MiB }
    )
    expect(verdict.descriptorsCounted).toBe(false)
    expect(verdict.descriptorGrowth).toBeNull()
    expect(verdict.descriptorMax).toBeNull()
    expect(verdict.status).toBe('failed')
    expect(verdict.problems).toEqual(['heap grew 1.9 MiB across the steady state'])
  })

  test('samples without an atBound mark count as steady', () => {
    const verdict = judgeChatSoak(flat(17, () => ({ atBound: undefined })))
    expect(verdict.status).toBe('passed')
  })
})

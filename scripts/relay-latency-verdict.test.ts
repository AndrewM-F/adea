// The relay latency verdict of the #31 soak (box 5): every turn answered once over the window.
import { describe, expect, test } from 'bun:test'

import {
  LATENCY_COLUMNS,
  judgeRelayLatency,
  parseLatencyCsv,
} from './diagnostics/relay-latency-verdict.mjs'

const START = 1_796_400_000
const HALF_HOUR = 30 * 60

function turns(count: number, overrides: (index: number) => object = () => ({})) {
  return Array.from({ length: count }, (_, index) => ({
    epoch: START + index * HALF_HOUR,
    status: 'answered',
    latencyMs: 4_000 + index * 10,
    answers: 1,
    ...overrides(index),
  }))
}

describe('relay latency verdict', () => {
  test('49 answered turns across 24 h pass and report the latency', () => {
    const result = judgeRelayLatency(turns(49))
    expect(result.verdict).toBe('pass')
    expect(result.stats).toMatchObject({ turns: 49, answered: 49, spanSeconds: 24 * 60 * 60 })
    expect(result.stats.p50Ms).toBe(4_240)
    expect(result.stats.maxMs).toBe(4_480)
  })

  test('a short run is inconclusive, never a pass', () => {
    expect(judgeRelayLatency(turns(10)).verdict).toBe('inconclusive')
    expect(judgeRelayLatency([]).verdict).toBe('inconclusive')
  })

  test('a timed-out, failed or duplicated turn fails', () => {
    const timeout = judgeRelayLatency(
      turns(49, (index) => (index === 7 ? { status: 'timeout', latencyMs: null } : {}))
    )
    expect(timeout.verdict).toBe('fail')
    expect(timeout.reasons).toEqual(['turn 8 was not answered (timeout)'])
    const twice = judgeRelayLatency(turns(49, (index) => (index === 3 ? { answers: 2 } : {})))
    expect(twice.reasons).toEqual(['turn 4 was answered 2 times'])
    const slow = judgeRelayLatency(
      turns(49, (index) => (index === 0 ? { latencyMs: 200_000 } : {}))
    )
    expect(slow.reasons).toEqual(['turn 1 took 200000 ms, over 180000 ms'])
  })

  test('a missed turn or out-of-order rows fail', () => {
    const rows = turns(50).filter((_, index) => index !== 20)
    expect(judgeRelayLatency(rows).reasons).toEqual([
      `no turn for ${2 * HALF_HOUR} s before turn 21`,
    ])
    const reordered = turns(49)
    reordered[5] = { ...reordered[5]!, epoch: reordered[4]!.epoch }
    expect(judgeRelayLatency(reordered).verdict).toBe('fail')
  })

  test('parses the probe CSV and reports malformed rows by line', () => {
    const text = [
      LATENCY_COLUMNS.join(','),
      '2026-12-04T10:00:00.000Z,1796378400,1,r31-vps,answered,4210,1',
      '2026-12-04T10:30:00.000Z,1796380200,2,r31-vps,timeout,,0',
      'broken,row',
    ].join('\n')
    const { rows, malformed, header } = parseLatencyCsv(text)
    expect(header).toBe(true)
    expect(rows).toEqual([
      expect.objectContaining({ status: 'answered', latencyMs: 4210, answers: 1 }),
      expect.objectContaining({ status: 'timeout', latencyMs: null, answers: 0 }),
    ])
    expect(malformed).toEqual([4])
  })
})

import { describe, expect, test } from 'bun:test'

import {
  checkFirstReplyDimensions,
  createFirstReplyRecorder,
  formatFirstReplyReport,
  percentile,
  summarizeFirstReply,
  summarizePhaseSamples,
  type FirstReplyDimensions,
  type FirstReplyTrace,
} from '../src/first-reply-latency'

const DIMENSIONS: FirstReplyDimensions = {
  start: 'warm',
  checkout: 'existing',
  host: 'local',
  route: 'local',
  harness: 'claude-code',
  model: 'anthropic/claude-sonnet-5-5',
}

function clock() {
  let at = 1_000
  return { now: () => at, advance: (ms: number) => (at += ms) }
}

describe('first reply recorder', () => {
  test('stamps each phase once on the monotonic clock, relative to submit', () => {
    const time = clock()
    const recorder = createFirstReplyRecorder({ now: time.now })
    recorder.begin('t1', DIMENSIONS)
    time.advance(5)
    recorder.mark('t1', 'accepted')
    time.advance(100)
    recorder.mark('t1', 'harness_ready')
    recorder.mark('t1', 'accepted')
    time.advance(900)
    recorder.mark('t1', 'first_provider_text')
    time.advance(20)
    recorder.mark('t1', 'first_visible_text')
    expect(recorder.open('t1')).toBe(false)
    expect(recorder.traces()).toEqual([
      {
        key: 't1',
        dimensions: DIMENSIONS,
        marks: {
          submit: 0,
          accepted: 5,
          harness_ready: 105,
          first_provider_text: 1005,
          first_visible_text: 1025,
        },
        outcome: 'replied',
      },
    ])
  })

  test('a refusal ends the turn as failed at the phase it had not reached, code only', () => {
    const recorder = createFirstReplyRecorder({ now: clock().now })
    recorder.begin('t1', DIMENSIONS)
    recorder.mark('t1', 'accepted')
    recorder.fail('t1', 'auth_required')
    recorder.begin('t2', DIMENSIONS)
    recorder.fail('t2', 'Sign in failed for someone@example.com', 'harness_ready')
    expect(recorder.traces().map((trace) => trace.failure)).toEqual([
      { phase: 'placement_ready', code: 'auth_required' },
      { phase: 'harness_ready', code: 'unknown' },
    ])
  })

  test('only known dimension values are kept', () => {
    expect(() =>
      checkFirstReplyDimensions({ ...DIMENSIONS, harness: 'my secret prompt' })
    ).toThrow()
    expect(() => checkFirstReplyDimensions({ ...DIMENSIONS, model: 'a b' })).toThrow()
    const recorder = createFirstReplyRecorder({ now: clock().now })
    recorder.begin('t1', { ...DIMENSIONS, model: undefined })
    recorder.describe('t1', { model: 'has spaces in it' })
    recorder.describe('t1', { start: 'cold', model: 'openai/gpt-5.5' })
    recorder.mark('t1', 'first_provider_text')
    recorder.publish('t1')
    expect(recorder.traces()[0]).toMatchObject({
      outcome: 'published',
      dimensions: { start: 'cold', model: 'openai/gpt-5.5' },
    })
  })

  test('is bounded', () => {
    const recorder = createFirstReplyRecorder({ now: clock().now, capacity: 3 })
    for (let index = 0; index < 10; index += 1) {
      recorder.begin(`t${index}`, DIMENSIONS)
      recorder.timeout(`t${index}`)
    }
    expect(recorder.traces().map((trace) => trace.key)).toEqual(['t7', 't8', 't9'])
  })
})

describe('summary', () => {
  test('nearest-rank percentiles', () => {
    const values = Array.from({ length: 20 }, (_, index) => index + 1)
    expect(percentile(values, 50)).toBe(10)
    expect(percentile(values, 95)).toBe(19)
    expect(percentile([7], 95)).toBe(7)
    expect(percentile([], 50)).toBeNaN()
    expect(summarizePhaseSamples([{ phase: 'steer.submit_to_ack', startMs: 1, endMs: 4 }])).toEqual(
      {
        'steer.submit_to_ack': { samples: 1, p50: 3, p95: 3 },
      }
    )
  })

  test('reports p50/p95, timeout rate, failures and the phase table per scenario', () => {
    const time = clock()
    const recorder = createFirstReplyRecorder({ now: time.now })
    for (let index = 0; index < 18; index += 1) {
      recorder.begin(`ok${index}`, DIMENSIONS)
      time.advance(10)
      recorder.mark(`ok${index}`, 'accepted')
      time.advance(100 + index)
      recorder.mark(`ok${index}`, 'first_provider_text')
      time.advance(5)
      recorder.mark(`ok${index}`, 'first_visible_text')
    }
    recorder.begin('slow', DIMENSIONS)
    recorder.timeout('slow')
    recorder.begin('refused', DIMENSIONS)
    recorder.fail('refused', 'sandbox_unavailable')
    recorder.begin('other', { ...DIMENSIONS, start: 'cold' })
    recorder.mark('other', 'first_visible_text')
    const summaries = summarizeFirstReply(recorder.traces())
    expect(summaries).toHaveLength(2)
    const warm = summaries[0]!
    expect(warm).toMatchObject({
      samples: 20,
      replied: 18,
      failed: 1,
      timedOut: 1,
      timeoutRate: 0.05,
      total: { samples: 18, p50: 123, p95: 132 },
      failures: { 'accepted:sandbox_unavailable': 1 },
    })
    expect(warm.phases.map((row) => [row.phase, row.from, row.p50])).toEqual([
      ['accepted', 'submit', 10],
      ['first_provider_text', 'accepted', 108],
      ['first_visible_text', 'first_provider_text', 5],
    ])
    const report = formatFirstReplyReport(summaries)
    expect(report).toContain('| claude-code · anthropic/claude-sonnet-5-5 · warm')
    expect(report).toContain('accepted:sandbox_unavailable ×1')
  })
})

test('reports host-only provider text separately from actual visible replies', () => {
  const time = clock()
  const recorder = createFirstReplyRecorder({ now: time.now })
  recorder.begin('host', DIMENSIONS)
  time.advance(100)
  recorder.mark('host', 'first_provider_text')
  recorder.publish('host')
  recorder.begin('visible', DIMENSIONS)
  time.advance(10)
  recorder.mark('visible', 'accepted')
  time.advance(290)
  recorder.mark('visible', 'first_provider_text')
  time.advance(100)
  recorder.mark('visible', 'first_visible_text')
  const [summary] = summarizeFirstReply(recorder.traces())
  expect(summary).toMatchObject({
    replied: 1,
    total: { samples: 1, p50: 400, p95: 400 },
    provider: { samples: 2, p50: 100, p95: 300 },
  })
  expect(summary!.phases.filter((row) => row.phase === 'first_provider_text')).toEqual([
    { phase: 'first_provider_text', from: 'submit', samples: 1, p50: 100, p95: 100 },
    { phase: 'first_provider_text', from: 'accepted', samples: 1, p50: 290, p95: 290 },
  ])
  const [hostOnly] = summarizeFirstReply(recorder.traces().slice(0, 1))
  expect(hostOnly!.total.samples).toBe(0)
  expect(hostOnly!.total.p50).toBeNaN()
  expect(formatFirstReplyReport([hostOnly!])).toContain('| 0 | n/a | n/a | 1 | 100.00 | 100.00 |')
})

test('invalid offsets do not count as successful visible replies or mix with partial cold turns', () => {
  const visible: FirstReplyTrace = {
    key: 'sample',
    dimensions: DIMENSIONS,
    outcome: 'replied',
    marks: { submit: 0, first_visible_text: 25 },
  }
  const invalid = [-1, Number.NaN, Number.POSITIVE_INFINITY].map((offset) => ({
    ...visible,
    marks: { submit: 0, first_visible_text: offset },
  }))
  const partial: FirstReplyTrace = {
    ...visible,
    dimensions: { ...DIMENSIONS, start: 'cold' },
    outcome: 'timeout',
    marks: { submit: 0, accepted: 5 },
  }
  const [warm, cold] = summarizeFirstReply([visible, ...invalid, partial])
  expect(warm).toMatchObject({ samples: 1, replied: 1, total: { samples: 1, p50: 25 } })
  expect(cold).toMatchObject({ samples: 1, replied: 0, timedOut: 1, total: { samples: 0 } })
})

test('an imported success needs its terminal observation and does not skew timeout rate', () => {
  const ticket: FirstReplyTrace = {
    key: 'receipt',
    dimensions: DIMENSIONS,
    outcome: 'replied',
    marks: { submit: 0, first_visible_text: 0 },
  }
  const [result] = summarizeFirstReply([
    ticket,
    { ...ticket, marks: { submit: 0 } },
    { ...ticket, outcome: 'published', marks: { submit: 0 } },
    { ...ticket, outcome: 'published', marks: { submit: 0, first_provider_text: 8 } },
    { ...ticket, outcome: 'timeout', marks: { submit: 0 } },
  ])
  expect(result).toMatchObject({
    samples: 3,
    replied: 1,
    timedOut: 1,
    timeoutRate: 1 / 3,
    total: { samples: 1, p50: 0 },
    provider: { samples: 1, p50: 8 },
  })
})

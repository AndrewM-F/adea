import { describe, expect, test } from 'bun:test'
import type { UsageReport, UsageTokenCounts } from '@adea-ai/types/dev-runtime'

import {
  agentName,
  agentOrder,
  agentTotals,
  cacheReadShare,
  chartSeries,
  formatCost,
  formatTokens,
  formatUsageCost,
  periodForRange,
  periodsForRange,
  rangeFor,
  reportMatches,
  reportStale,
  todayTotals,
} from '../src/usage-app/model'
import { barLayout, valueTicks } from '../src/usage-app/stacked-bars'

const counts = (tokens: number, cost: number, cacheRead = 0): UsageTokenCounts => ({
  inputTokens: String(tokens - cacheRead),
  outputTokens: '0',
  cacheCreationTokens: '0',
  cacheReadTokens: String(cacheRead),
  totalTokens: String(tokens),
  costMicros: String(cost),
})

const report: UsageReport = {
  granularity: 'daily',
  basis: 'local_transcript_estimate',
  engine: { name: 'ccusage', version: '20.0.48' },
  generatedAt: '2026-11-10T08:00:00.000Z',
  timezone: 'Europe/London',
  offlinePrices: true,
  agents: ['claude', 'codex'],
  rows: [
    {
      period: '2026-11-09',
      ...counts(300, 3_000_000),
      agents: [
        {
          agent: 'codex',
          ...counts(200, 1_000_000),
          models: [{ model: 'gpt', ...counts(200, 1_000_000) }],
        },
        {
          agent: 'claude',
          ...counts(100, 2_000_000, 90),
          models: [{ model: 'opus', ...counts(100, 2_000_000, 90) }],
        },
      ],
    },
    {
      period: '2026-11-10',
      ...counts(50, 4_000_000),
      agents: [
        {
          agent: 'claude',
          ...counts(50, 4_000_000),
          models: [{ model: 'opus', ...counts(50, 4_000_000) }],
        },
      ],
    },
  ],
  omittedRows: 0,
  totals: counts(350, 7_000_000, 90),
  unpricedModels: [],
}

describe('Usage model', () => {
  test('names agents, and capitalises ones it does not know', () => {
    expect(agentName('claude')).toBe('Claude Code')
    expect(agentName('newagent')).toBe('Newagent')
  })

  test('formats tokens and micro-dollar costs', () => {
    expect(formatTokens('24900000000')).toBe('24.9B')
    expect(formatTokens('1500000')).toBe('1.5M')
    expect(formatTokens('999')).toBe('999')
    // Rounding carries into the next unit: these read "1000K" and "1000.0M".
    expect(formatTokens('999499')).toBe('999K')
    expect(formatTokens('999500')).toBe('1.0M')
    expect(formatTokens('999999999')).toBe('1.0B')
    expect(formatCost('2253000000')).toBe('$2,253')
    expect(formatCost('3730000')).toBe('$3.73')
  })

  test('a reported cost reads as money, never as float noise', () => {
    // Row 6 of the 2026-11-27 Mac cert: a lead turn read "Cost 0.00015791440000000002 USD".
    expect(formatUsageCost('0.00015791440000000002', 'USD')).toBe('<$0.01')
    expect(formatUsageCost('0.0123', 'USD')).toBe('$0.01')
    expect(formatUsageCost('3.73', 'USD')).toBe('$3.73')
    expect(formatUsageCost('2253', 'USD')).toBe('$2,253')
    expect(formatUsageCost('0', 'USD')).toBe('$0.00')
    // Another currency, or text that is not a plain decimal, is shown as reported.
    expect(formatUsageCost('0.5', 'EUR')).toBe('0.5 EUR')
    expect(formatUsageCost('1e-4', 'USD')).toBe('1e-4 USD')
  })

  // Dec 4 feedback: 7 days of data needs no Week or Month grouping.
  test('a range offers only the groupings it holds more than one of', () => {
    expect(periodsForRange(7)).toEqual(['day', 'session', 'blocks'])
    expect(periodsForRange(14)).toEqual(['day', 'week', 'session', 'blocks'])
    expect(periodsForRange(30)).toEqual(['day', 'week', 'session', 'blocks'])
    expect(periodsForRange(90)).toEqual(['day', 'week', 'month', 'session', 'blocks'])
  })

  test('a grouping the range does not offer falls back to Day', () => {
    expect(periodForRange('month', 30)).toBe('day')
    expect(periodForRange('week', 7)).toBe('day')
    expect(periodForRange('session', 7)).toBe('session')
    expect(periodForRange('month', 90)).toBe('month')
  })

  test('a 14-day range is today and the 13 days before it', () => {
    expect(rangeFor(14, new Date(2026, 10, 10, 9))).toEqual({
      since: '2026-10-28',
      until: '2026-11-10',
    })
  })

  test('orders agents by the chosen measure and stacks them per period', () => {
    expect(agentOrder(report, 'cost')).toEqual(['claude', 'codex'])
    expect(agentOrder(report, 'tokens')).toEqual(['codex', 'claude'])
    const { labels, series } = chartSeries(report, 'cost')
    expect(labels).toHaveLength(2)
    expect(series.map((entry) => entry.label)).toEqual(['Claude Code', 'Codex'])
    expect(series[0]!.data).toEqual([2, 4])
    expect(series[1]!.data).toEqual([1, 0])
  })

  test('the token chart includes cache reads and plots millions of tokens', () => {
    const { series } = chartSeries(report, 'tokens')
    expect(series.find((entry) => entry.label === 'Claude Code')?.data).toEqual([0.0001, 0.00005])
  })

  // Hosts leave out periods with no use, so 9 and 13 November stood side by side as if in a row.
  test('a day, week or month with no use keeps its empty place on the chart', () => {
    const [first, second] = report.rows
    const at = (granularity: UsageReport['granularity'], a: string, b: string, until: string) =>
      chartSeries(
        {
          ...report,
          granularity,
          until,
          rows: [
            { ...first!, period: a },
            { ...second!, period: b },
          ],
        },
        'cost'
      )
    const days = at('daily', '2026-10-30', '2026-11-02', '2026-11-03')
    expect(days.labels).toHaveLength(5)
    expect(days.series[0]!.data).toEqual([2, 0, 0, 4, 0])
    expect(at('weekly', '2026-10-26', '2026-11-09', '2026-11-15').series[0]!.data).toEqual([
      2, 0, 4,
    ])
    expect(at('monthly', '2026-11', '2027-01', '2027-02-01').series[0]!.data).toEqual([2, 0, 4, 0])
  })

  test('an agent switched off in Sources leaves the chart; the rest keep their colours', () => {
    const all = chartSeries(report, 'cost')
    const { series } = chartSeries(report, 'cost', new Set(['claude']))
    expect(series.map((entry) => entry.label)).toEqual(['Codex'])
    expect(series[0]!.color).toBe(all.series[1]!.color)
  })

  test('bars keep a readable width however few periods there are', () => {
    // Two months across a wide card: bars stay at most 44 px and sit centred in their slots.
    const two = barLayout(2, 1000)
    expect(two.bar).toBe(44)
    expect(two.x(0)).toBeCloseTo(48 + (476 - 44) / 2)
    expect([0, 1].every(two.labelShown)).toBe(true)
    // Ninety days in a narrow card: labels thin out, the newest is always kept.
    const ninety = barLayout(90, 600)
    expect(ninety.labelShown(89)).toBe(true)
    expect(
      Array.from({ length: 90 }, (_, i) => ninety.labelShown(i)).filter(Boolean).length
    ).toBeLessThan(20)
  })

  // A $96 day drew its lines at $33.33 and $66.67.
  test('the value axis has round steps up to the tallest stack', () => {
    expect(valueTicks(96)).toEqual([0, 25, 50, 75, 100])
    expect(valueTicks(100)).toEqual([0, 25, 50, 75, 100])
    expect(valueTicks(101)).toEqual([0, 50, 100, 150])
    expect(valueTicks(0.9)).toEqual([0, 0.25, 0.5, 0.75, 1])
    expect(valueTicks(0.3)).toEqual([0, 0.1, 0.2, 0.3])
    expect(valueTicks(1234)).toEqual([0, 500, 1000, 1500])
    expect(valueTicks(0)).toEqual([0, 0.25, 0.5, 0.75, 1])
  })

  // At 90 days the last label read "Nov": the day ran past the chart's edge.
  test('no period label runs past the chart, and none overlap', () => {
    for (const [count, width] of [
      [30, 820],
      [90, 820],
      [90, 340],
    ] as const) {
      const label = 40
      const layout = barLayout(count, width, 48, label)
      const middles = Array.from({ length: count }, (_, i) => i)
        .filter(layout.labelShown)
        .map(layout.labelX)
      expect(middles.at(-1)! + label / 2).toBeLessThanOrEqual(width)
      for (const [i, middle] of middles.entries())
        if (i > 0) expect(middle - middles[i - 1]!).toBeGreaterThanOrEqual(label)
    }
  })

  test('a report older than the cache window is stale', () => {
    expect(reportStale(report, new Date('2026-11-10T08:04:00Z'))).toBe(false)
    expect(reportStale(report, new Date('2026-11-10T08:06:00Z'))).toBe(true)
  })

  test('totals each agent across periods with merged models', () => {
    const claude = agentTotals(report).find((row) => row.agent === 'claude')!
    expect(claude.totalTokens).toBe('150')
    expect(claude.costMicros).toBe('6000000')
    expect(claude.models).toEqual([{ model: 'opus', ...counts(150, 6_000_000, 90) }])
  })

  test('reports the cache-read share and today only when the newest row is today', () => {
    expect(cacheReadShare(report.totals)).toBe(26)
    expect(todayTotals(report, '2026-11-10')?.costMicros).toBe('4000000')
    expect(todayTotals(report, '2026-11-11')).toBeUndefined()
  })
})

describe('a report shows only for the query it answers (#251)', () => {
  const query = { granularity: 'daily' as const, onlinePrices: false }
  test('the same grouping, range and prices match', () => {
    expect(reportMatches(report, query)).toBe(true)
  })
  test('a new period, range or price source does not show the previous report', () => {
    expect(reportMatches(report, { ...query, granularity: 'weekly' })).toBe(false)
    expect(reportMatches(report, { ...query, since: '2026-11-01' })).toBe(false)
    expect(reportMatches(report, { ...query, onlinePrices: true })).toBe(false)
  })
})

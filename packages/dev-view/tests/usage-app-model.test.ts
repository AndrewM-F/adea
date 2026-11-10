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
  rangeFor,
  reportMatches,
  todayTotals,
} from '../src/usage-app/model'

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
    expect(formatCost('2253000000')).toBe('$2,253')
    expect(formatCost('3730000')).toBe('$3.73')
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

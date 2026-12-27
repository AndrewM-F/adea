import { expect, test } from 'bun:test'
import type { UsageReport, UsageReportRow } from '@adea-ai/types/dev-runtime'

import { agentTotals, chartSeries } from '../src/usage-app/model'

const zero = {
  inputTokens: '0',
  outputTokens: '0',
  cacheCreationTokens: '0',
  cacheReadTokens: '0',
  totalTokens: '0',
  costMicros: '0',
}

function report(
  rows: UsageReportRow[],
  granularity: UsageReport['granularity'] = 'daily'
): UsageReport {
  return {
    granularity,
    rows,
    basis: 'local_transcript_estimate',
    engine: { name: 'ccusage', version: '20.0.48' },
    generatedAt: '2026-01-01T00:00:00.000Z',
    timezone: 'UTC',
    offlinePrices: true,
    agents: [],
    omittedRows: 0,
    totals: zero,
    unpricedModels: [],
  }
}

const labels = (granularity: UsageReport['granularity'], ...periods: string[]) =>
  chartSeries(
    report(
      periods.map((period) => ({ ...zero, period, agents: [] })),
      granularity
    ),
    'cost'
  ).labels
const day = (date: Date) => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
const month = (date: Date) =>
  date.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })

test('calendar labels follow local date formatting across gaps and grouping changes', () => {
  expect(labels('daily', '2024-02-28', '2024-03-01')).toEqual([
    day(new Date(2024, 1, 28)),
    day(new Date(2024, 1, 29)),
    day(new Date(2024, 2, 1)),
  ])
  expect(labels('monthly', '2025-12', '2026-01')).toEqual([
    month(new Date(2025, 11, 1)),
    month(new Date(2026, 0, 1)),
  ])
  expect(labels('session', 'first', '2026-01', 'last')).toEqual([
    'first',
    day(new Date(2026, 0, 1)),
    'last',
  ])
})

test('repeated rows keep exact totals, first agent order and stable model ties', () => {
  const value = '9007199254740993'
  const first = Object.freeze({
    ...zero,
    agent: 'z',
    totalTokens: value,
    models: Object.freeze(['z', 'a'].map((model) => ({ ...zero, model, costMicros: value }))),
  })
  const row = {
    ...zero,
    period: '2026-01-01',
    agents: Object.freeze([first, { ...zero, agent: 'a', models: [] }]),
  }
  const input = report(Array.from({ length: 90 }, () => row))
  const totals = agentTotals(input)
  expect(totals.map((item) => item.agent)).toEqual(['z', 'a'])
  const expected = (90n * BigInt(value)).toString()
  expect(totals[0]?.totalTokens).toBe(expected)
  expect(totals[0]?.models).toEqual(
    ['z', 'a'].map((model) => ({ ...zero, model, costMicros: expected }))
  )
  expect(agentTotals(input)[0]?.models).not.toBe(totals[0]?.models)
})

test('bad counts still fail in agent order before model totals', () => {
  const invalid = (value: string) => ({
    ...zero,
    agent: 'a',
    inputTokens: value,
    models: [
      {
        ...zero,
        model: 'm',
        get inputTokens(): string {
          throw new Error('model read too early')
        },
      },
    ],
  })
  const input = report([
    { ...zero, period: '2026-01-01', agents: [invalid('1'), invalid('bad-agent')] },
  ])
  expect(() => agentTotals(input)).toThrow(SyntaxError)
})

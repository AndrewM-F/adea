/*
 * The Usage app's pure model: labels, number formatting, date ranges and the chart's series. Kept
 * free of Solid and the runtime so it is tested on its own.
 */
import type {
  UsageAgentRow,
  UsageReport,
  UsageReportGranularity,
  UsageReportRow,
  UsageTokenCounts,
} from '@adea-ai/types/dev-runtime'

export type UsagePeriod = 'day' | 'week' | 'month' | 'session' | 'blocks'

export const USAGE_PERIODS: readonly { id: UsagePeriod; label: string }[] = [
  { id: 'day', label: 'Day' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
  { id: 'session', label: 'Session' },
  { id: 'blocks', label: '5-hour blocks' },
]

export const PERIOD_GRANULARITY: Record<UsagePeriod, UsageReportGranularity> = {
  day: 'daily',
  week: 'weekly',
  month: 'monthly',
  session: 'session',
  blocks: 'blocks',
}

/**
 * The groupings worth offering for a range of `days`: a calendar grouping only when the range holds
 * more than one of its buckets (a week needs more than 7 days, a month more than 31), so 7 days
 * groups by day alone. Sessions and 5-hour blocks are lists, not buckets, and are always offered.
 */
export function periodsForRange(days: number): readonly UsagePeriod[] {
  return USAGE_PERIODS.map((entry) => entry.id).filter(
    (id) => (id !== 'week' || days > 7) && (id !== 'month' || days > 31)
  )
}

/** The chosen grouping when the range offers it, else the finest one it offers (Day). */
export function periodForRange(chosen: UsagePeriod, days: number): UsagePeriod {
  const offered = periodsForRange(days)
  return offered.includes(chosen) ? chosen : offered[0]!
}

export const USAGE_RANGES = [
  { days: 7, label: 'Last 7 days' },
  { days: 14, label: 'Last 14 days' },
  { days: 30, label: 'Last 30 days' },
  { days: 90, label: 'Last 90 days' },
] as const
export type UsageRangeDays = (typeof USAGE_RANGES)[number]['days']

const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  opencode: 'OpenCode',
  amp: 'Amp',
  droid: 'Droid',
  codebuff: 'Codebuff',
  hermes: 'Hermes',
  goose: 'Goose',
  openclaw: 'OpenClaw',
  kilo: 'Kilo',
  kimi: 'Kimi',
  qwen: 'Qwen',
  copilot: 'Copilot CLI',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
  grok: 'Grok',
  zcode: 'ZCode',
}

export function agentName(agent: string): string {
  return AGENT_NAMES[agent] ?? agent.charAt(0).toUpperCase() + agent.slice(1)
}

/** A stable chart colour per agent, from the theme's six chart tokens. */
export function agentColor(agent: string, order: readonly string[]): string {
  const index = order.indexOf(agent)
  return `var(--chart-${((index < 0 ? 0 : index) % 6) + 1})`
}

/** `YYYY-MM-DD` in local time. */
const pad = (value: number) => String(value).padStart(2, '0')

export function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The inclusive range ending today: 14 days is today and the 13 before it. */
export function rangeFor(days: number, now: Date): { since: string; until: string } {
  const start = new Date(now)
  start.setDate(start.getDate() - (days - 1))
  return { since: localDay(start), until: localDay(now) }
}

export function formatTokens(value: string | bigint): string {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  // Each unit starts where the one below would round up to 1000 of its own.
  if (n >= 999.95e6) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 999.5e3) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`
  return String(Math.round(n))
}

export function formatCost(micros: string | bigint): string {
  const dollars = Number(micros) / 1_000_000
  if (!Number.isFinite(dollars)) return '—'
  if (dollars >= 100) return `$${Math.round(dollars).toLocaleString('en-US')}`
  return `$${dollars.toFixed(2)}`
}

/**
 * A cost a producer reported as decimal text, written as the Usage app writes money: whole cents,
 * and "<$0.01" for less than a cent. A USD amount used to be shown as that text, so a turn read
 * "Cost 0.00015791440000000002 USD" (row 6 of the 2026-11-27 Mac cert). Another currency, or text
 * that is not a plain decimal, is shown as reported.
 */
export function formatUsageCost(amount: string, currency: string): string {
  const value = /^\d+(?:\.\d+)?$/.test(amount) ? Number(amount) : Number.NaN
  if (currency !== 'USD' || !Number.isFinite(value)) return `${amount} ${currency}`
  if (value > 0 && value < 0.01) return '<$0.01'
  return formatCost(String(Math.round(value * 1_000_000)))
}

export function share(part: string, whole: string): number {
  const total = Number(whole)
  return total > 0 ? Math.round((Number(part) / total) * 100) : 0
}

/** Agents ordered by their share of the measure, largest first (the chart and table order). */
export function agentOrder(report: UsageReport, measure: 'cost' | 'tokens'): string[] {
  const totals = new Map<string, number>()
  for (const row of report.rows)
    for (const agent of row.agents)
      totals.set(
        agent.agent,
        (totals.get(agent.agent) ?? 0) +
          Number(measure === 'cost' ? agent.costMicros : agent.totalTokens)
      )
  return [...totals].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id)
}

function appendRow<T>(groups: Map<string, T[]>, key: string, row: T): void {
  const rows = groups.get(key)
  if (rows) rows.push(row)
  else groups.set(key, [row])
}

/** Per-agent totals across the report, with each agent's models merged. */
export function agentTotals(report: UsageReport): UsageAgentRow[] {
  const byAgent = new Map<string, UsageAgentRow[]>()
  for (const row of report.rows)
    for (const agent of row.agents) appendRow(byAgent, agent.agent, agent)
  return [...byAgent].map(([agent, rows]) => {
    const models = new Map<string, UsageTokenCounts[]>()
    for (const row of rows) for (const model of row.models) appendRow(models, model.model, model)
    return {
      agent,
      ...sumCounts(rows),
      models: [...models]
        .map(([model, parts]) => ({ model, ...sumCounts(parts) }))
        .toSorted((a, b) => Number(b.costMicros) - Number(a.costMicros)),
    }
  })
}

const COUNT_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationTokens',
  'cacheReadTokens',
  'totalTokens',
  'costMicros',
] as const

function sumCounts(rows: readonly UsageTokenCounts[]): UsageTokenCounts {
  const totals = Object.fromEntries(COUNT_KEYS.map((key) => [key, 0n])) as Record<
    (typeof COUNT_KEYS)[number],
    bigint
  >
  for (const row of rows) for (const key of COUNT_KEYS) totals[key] += BigInt(row[key])
  return Object.fromEntries(
    COUNT_KEYS.map((key) => [key, totals[key].toString()])
  ) as UsageTokenCounts
}

function periodLabels(
  rows: readonly Pick<UsageReportRow, 'period'>[],
  granularity: UsageReportGranularity
): string[] {
  // Keep the locale and time zone local to this chart, and skip the
  // formatter entirely for reports with only non-calendar labels.
  let formatter: Intl.DateTimeFormat | undefined
  return rows.map((row) => {
    const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(row.period)
    if (!match) return row.period
    const [, year, month, day] = match
    const date = new Date(Number(year), Number(month) - 1, Number(day ?? 1))
    formatter ??= new Intl.DateTimeFormat(
      undefined,
      granularity === 'monthly'
        ? { month: 'short', year: 'numeric' }
        : { month: 'short', day: 'numeric' }
    )
    return formatter.format(date)
  })
}

/** The period after `period` (`YYYY-MM-DD` or `YYYY-MM`), in UTC so clock changes cannot skip one. */
function nextPeriod(period: string, granularity: UsageReportGranularity): string {
  const date = new Date(`${period.slice(0, 7)}-${period.slice(8) || '01'}T00:00:00Z`)
  if (granularity === 'monthly') date.setUTCMonth(date.getUTCMonth() + 1)
  else date.setUTCDate(date.getUTCDate() + (granularity === 'weekly' ? 7 : 1))
  return date.toISOString().slice(0, granularity === 'monthly' ? 7 : 10)
}

/**
 * The chart's periods, from the first one with use to the end of the range. The host leaves out
 * periods with no use; drawn without them, days a week apart would stand side by side.
 */
function chartRows(report: UsageReport): readonly Pick<UsageReportRow, 'period' | 'agents'>[] {
  const { granularity, rows } = report
  const known = new Map(rows.map((row) => [row.period, row]))
  const shape = granularity === 'monthly' ? /^\d{4}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/
  if (rows.length === 0 || !rows.every((row) => shape.test(row.period))) return rows
  const last = rows.at(-1)!.period
  const end = report.until && report.until > last ? report.until : last
  const filled: Pick<UsageReportRow, 'period' | 'agents'>[] = []
  for (let at = rows[0]!.period; at <= end; at = nextPeriod(at, granularity))
    filled.push(known.get(at) ?? { period: at, agents: [] })
  return filled
}

/**
 * Stacked series for the chart: one per agent, aligned to the periods. Dollars or millions of tokens.
 * Agents switched off in Sources are left out; the rest keep the colours they have with all shown.
 */
export function chartSeries(
  report: UsageReport,
  measure: 'cost' | 'tokens',
  hidden: ReadonlySet<string> = new Set()
): { labels: string[]; series: { label: string; data: number[]; color: string }[] } {
  const order = agentOrder(report, measure)
  const rows = chartRows(report)
  const labels = periodLabels(rows, report.granularity)
  const series = order
    .filter((agent) => !hidden.has(agent))
    .map((agent) => ({
      label: agentName(agent),
      color: agentColor(agent, order),
      data: rows.map((row) => {
        const found = row.agents.find((candidate) => candidate.agent === agent)
        if (!found) return 0
        return measure === 'cost'
          ? Number(found.costMicros) / 1_000_000
          : Number(found.totalTokens) / 1_000_000
      }),
    }))
  return { labels, series }
}

/** How much of the token total is cache reads (the usual reason totals look huge). */
export function cacheReadShare(totals: UsageTokenCounts): number {
  return share(totals.cacheReadTokens, totals.totalTokens)
}

/** The newest row's totals, when the newest row is today (the "Today" tile). */
export function todayTotals(report: UsageReport, today: string): UsageTokenCounts | undefined {
  const last = report.rows.at(-1)
  return last && last.period === today ? last : undefined
}

/** Whether a report is older than the host's cache window, so the view asks for a fresh scan. */
export const USAGE_STALE_MS = 5 * 60_000
export function reportStale(report: Pick<UsageReport, 'generatedAt'>, now: Date): boolean {
  const at = Date.parse(report.generatedAt)
  return Number.isFinite(at) && now.getTime() - at >= USAGE_STALE_MS
}

/**
 * Whether a report answers this query: same grouping, date range and price source. While a new
 * period or range is being read, the previous report must not show under the new labels.
 */
export function reportMatches(
  report: UsageReport,
  query: Readonly<{
    granularity: UsageReportGranularity
    since?: string
    until?: string
    onlinePrices?: boolean
  }>
): boolean {
  return (
    report.granularity === query.granularity &&
    report.since === query.since &&
    report.until === query.until &&
    report.offlinePrices === (query.onlinePrices !== true)
  )
}

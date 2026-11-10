// The Usage app's wire DTOs (`dev.usage.*`): token use and estimated cost across every coding
// agent on the machine, reported by the bundled ccusage. Every figure is an estimate read from the
// agents' local transcripts and is never billing truth, so the report says so (`basis`). Token
// counts and costs travel as decimal strings: totals overflow 32 bits and a cost is carried in
// micro-dollars so no float rounding reaches the wire.
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
  timestamp,
  uint64Pattern,
} from './dev-runtime-validation-internal'

export const usageReportGranularities = ['daily', 'weekly', 'monthly', 'session', 'blocks'] as const
export type UsageReportGranularity = (typeof usageReportGranularities)[number]

export type UsageTokenCounts = Readonly<{
  inputTokens: string
  outputTokens: string
  cacheCreationTokens: string
  cacheReadTokens: string
  totalTokens: string
  /** Estimated cost in micro-dollars, priced models only. */
  costMicros: string
}>

export type UsageModelBreakdown = UsageTokenCounts & Readonly<{ model: string }>

export type UsageAgentRow = UsageTokenCounts &
  Readonly<{
    /** ccusage's agent id: `claude`, `codex`, `pi`, `opencode`, … */
    agent: string
    models: readonly UsageModelBreakdown[]
  }>

export type UsageReportRow = UsageTokenCounts &
  Readonly<{
    /** The day (`YYYY-MM-DD`), ISO week start, month (`YYYY-MM`) or session id. */
    period: string
    /** Session rows: the last transcript activity. */
    lastActivity?: string
    agents: readonly UsageAgentRow[]
  }>

/** One Claude billing window (ccusage `blocks`; Claude Code only). */
export type UsageBlock = Readonly<{
  id: string
  startTime: string
  endTime: string
  actualEndTime?: string
  active: boolean
  gap: boolean
  totalTokens: string
  costMicros: string
  models: readonly string[]
  /** Active block only: cost an hour at the current rate. */
  burnRateCostMicrosPerHour?: string
  projection?: Readonly<{ costMicros: string; totalTokens: string; remainingMinutes: number }>
}>

export type UsageReport = Readonly<{
  granularity: UsageReportGranularity
  basis: 'local_transcript_estimate'
  engine: Readonly<{ name: 'ccusage'; version: string }>
  generatedAt: string
  timezone: string
  /** Prices came from ccusage's bundled list (true) or were refreshed online. */
  offlinePrices: boolean
  since?: string
  until?: string
  /** Agents whose transcripts were found and read, by ccusage id. */
  agents: readonly string[]
  rows: readonly UsageReportRow[]
  /** Rows dropped by the row cap (oldest first), so a capped report never looks complete. */
  omittedRows: number
  totals: UsageTokenCounts
  /** Models ccusage has no price for; their tokens count, their cost does not. */
  unpricedModels: readonly string[]
  blocks?: readonly UsageBlock[]
}>

export type UsageBinaryState = 'ready' | 'missing' | 'digest_mismatch'

export type UsageAppState = Readonly<{
  enabled: boolean
  engine: Readonly<{ name: 'ccusage'; version: string; state: UsageBinaryState }>
  /** The folders a report reads, as display paths (`~/.claude/projects`, …). */
  sources: readonly string[]
}>

const counts = (item: Record<string, unknown>, path: string) => {
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cacheCreationTokens',
    'cacheReadTokens',
    'totalTokens',
    'costMicros',
  ]) {
    const value = item[key]
    if (typeof value !== 'string' || !uint64Pattern.test(value) || value.length > 24)
      fail(`${path}.${key}`, 'expected a decimal count')
  }
}

const COUNT_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheCreationTokens',
  'cacheReadTokens',
  'totalTokens',
  'costMicros',
] as const

const decimal = (value: unknown, path: string) => {
  if (typeof value !== 'string' || !uint64Pattern.test(value) || value.length > 24)
    fail(path, 'expected a decimal count')
}

function list<T>(
  value: unknown,
  path: string,
  max: number,
  each: (item: unknown, at: string) => T
) {
  if (!Array.isArray(value)) fail(path, 'expected an array')
  if (value.length > max) fail(path, `expected at most ${max} items`)
  return value.map((item, index) => each(item, `${path}[${index}]`))
}

function decodeModel(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(item, ['model', ...COUNT_KEYS], [], path)
  stringValue(item.model, `${path}.model`, 1, 256)
  counts(item, path)
}

function decodeAgentRow(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(item, ['agent', 'models', ...COUNT_KEYS], [], path)
  stringValue(item.agent, `${path}.agent`, 1, 64)
  counts(item, path)
  list(item.models, `${path}.models`, 64, decodeModel)
}

function decodeRow(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(item, ['period', 'agents', ...COUNT_KEYS], ['lastActivity'], path)
  stringValue(item.period, `${path}.period`, 1, 256)
  if (item.lastActivity !== undefined) timestamp(item.lastActivity, `${path}.lastActivity`)
  counts(item, path)
  list(item.agents, `${path}.agents`, 64, decodeAgentRow)
}

function decodeBlock(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(
    item,
    ['id', 'startTime', 'endTime', 'active', 'gap', 'totalTokens', 'costMicros', 'models'],
    ['actualEndTime', 'burnRateCostMicrosPerHour', 'projection'],
    path
  )
  stringValue(item.id, `${path}.id`, 1, 64)
  timestamp(item.startTime, `${path}.startTime`)
  timestamp(item.endTime, `${path}.endTime`)
  if (item.actualEndTime !== undefined) timestamp(item.actualEndTime, `${path}.actualEndTime`)
  literal(item.active, [true, false], `${path}.active`)
  literal(item.gap, [true, false], `${path}.gap`)
  decimal(item.totalTokens, `${path}.totalTokens`)
  decimal(item.costMicros, `${path}.costMicros`)
  list(item.models, `${path}.models`, 64, (model, at) => stringValue(model, at, 1, 256))
  if (item.burnRateCostMicrosPerHour !== undefined)
    decimal(item.burnRateCostMicrosPerHour, `${path}.burnRateCostMicrosPerHour`)
  if (item.projection !== undefined) {
    const projection = record(item.projection, `${path}.projection`)
    exactKeys(
      projection,
      ['costMicros', 'totalTokens', 'remainingMinutes'],
      [],
      `${path}.projection`
    )
    decimal(projection.costMicros, `${path}.projection.costMicros`)
    decimal(projection.totalTokens, `${path}.projection.totalTokens`)
    integerValue(projection.remainingMinutes, `${path}.projection.remainingMinutes`, 0, 100_000)
  }
}

/** The bound on report rows the host sends; older rows are dropped and counted. */
export const USAGE_REPORT_MAX_ROWS = 400

export function decodeUsageReport(value: unknown, path = 'reply.value'): UsageReport {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'granularity',
      'basis',
      'engine',
      'generatedAt',
      'timezone',
      'offlinePrices',
      'agents',
      'rows',
      'omittedRows',
      'totals',
      'unpricedModels',
    ],
    ['since', 'until', 'blocks'],
    path
  )
  literal(item.granularity, usageReportGranularities, `${path}.granularity`)
  literal(item.basis, ['local_transcript_estimate'], `${path}.basis`)
  const engine = record(item.engine, `${path}.engine`)
  exactKeys(engine, ['name', 'version'], [], `${path}.engine`)
  literal(engine.name, ['ccusage'], `${path}.engine.name`)
  stringValue(engine.version, `${path}.engine.version`, 1, 64)
  timestamp(item.generatedAt, `${path}.generatedAt`)
  stringValue(item.timezone, `${path}.timezone`, 1, 64)
  literal(item.offlinePrices, [true, false], `${path}.offlinePrices`)
  if (item.since !== undefined) stringValue(item.since, `${path}.since`, 10, 10)
  if (item.until !== undefined) stringValue(item.until, `${path}.until`, 10, 10)
  list(item.agents, `${path}.agents`, 64, (agent, at) => stringValue(agent, at, 1, 64))
  list(item.rows, `${path}.rows`, USAGE_REPORT_MAX_ROWS, decodeRow)
  integerValue(item.omittedRows, `${path}.omittedRows`, 0, 10_000_000)
  const totals = record(item.totals, `${path}.totals`)
  exactKeys(totals, [...COUNT_KEYS], [], `${path}.totals`)
  counts(totals, `${path}.totals`)
  list(item.unpricedModels, `${path}.unpricedModels`, 256, (model, at) =>
    stringValue(model, at, 1, 256)
  )
  if (item.blocks !== undefined)
    list(item.blocks, `${path}.blocks`, USAGE_REPORT_MAX_ROWS, decodeBlock)
  return value as UsageReport
}

export function decodeUsageAppState(value: unknown, path = 'reply.value'): UsageAppState {
  const item = record(value, path)
  exactKeys(item, ['enabled', 'engine', 'sources'], [], path)
  literal(item.enabled, [true, false], `${path}.enabled`)
  const engine = record(item.engine, `${path}.engine`)
  exactKeys(engine, ['name', 'version', 'state'], [], `${path}.engine`)
  literal(engine.name, ['ccusage'], `${path}.engine.name`)
  stringValue(engine.version, `${path}.engine.version`, 1, 64)
  literal(engine.state, ['ready', 'missing', 'digest_mismatch'], `${path}.engine.state`)
  list(item.sources, `${path}.sources`, 64, (source, at) => stringValue(source, at, 1, 512))
  return value as UsageAppState
}

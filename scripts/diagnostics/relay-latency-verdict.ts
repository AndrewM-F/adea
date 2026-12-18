// The verdict of the relay latency half of the #31 soak (box 5, handoff V4 step 2).
//
// The probe (scripts/diagnostics/relay-latency-probe.ts) sends one web turn through octy.ink to the soak
// machine every 30 minutes and appends one CSV row per turn. This module judges those rows, so the
// rule is pinned by unit tests and cannot drift.
//
// The rule: the turns must cover the window (24 h by default) at the probe's cadence, every turn
// must be answered exactly once, and no answer may take longer than the ceiling. A run that does
// not cover the window is `inconclusive`, never a pass. The latency figures are reported either
// way, since #31 asks for measured relay latency, not only a pass.

export const LATENCY_COLUMNS = Object.freeze([
  'utc',
  'epoch_s',
  'probe',
  'machine',
  'status',
  'latency_ms',
  'answers',
])

/** One probe turn, as the CSV records it. */
export interface LatencyRow {
  utc: string
  epoch: number
  probe: string
  machine: string
  status: string
  latencyMs: number | null
  answers: number
}

/** The fields of a turn the verdict reads. */
export type JudgedRow = Pick<LatencyRow, 'epoch' | 'status' | 'latencyMs' | 'answers'>

/** The latency figures reported with every verdict. */
export interface LatencyStats {
  turns: number
  answered: number
  p50Ms: number | null
  p95Ms: number | null
  maxMs: number | null
  spanSeconds: number
}

export interface LatencyVerdict {
  verdict: 'pass' | 'fail' | 'inconclusive'
  reasons: string[]
  stats: LatencyStats
}

export const LATENCY_LIMITS = Object.freeze({
  /** The window the turns must span, first to last. */
  windowSeconds: 24 * 60 * 60,
  /** The probe's cadence; a gap over one and a half times this is a missed turn. */
  intervalSeconds: 30 * 60,
  /** The slowest answer that still counts as answered: a turn waits for a model, not a ping. */
  ceilingMs: 180_000,
})

/** Parses the probe's CSV. Rows that do not have every column are reported, never dropped. */
export function parseLatencyCsv(text: string): {
  rows: LatencyRow[]
  malformed: number[]
  header: boolean
} {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
  if (lines.length === 0) return { rows: [], malformed: [], header: false }
  const header = lines[0] === LATENCY_COLUMNS.join(',')
  const rows: LatencyRow[] = []
  const malformed: number[] = []
  for (const [index, line] of lines.slice(header ? 1 : 0).entries()) {
    const cells = line.split(',')
    const epoch = Number(cells[1])
    const latency = cells[5] === '' ? null : Number(cells[5])
    const answers = Number(cells[6])
    if (
      cells.length !== LATENCY_COLUMNS.length ||
      !Number.isFinite(epoch) ||
      (latency !== null && !Number.isFinite(latency)) ||
      !Number.isInteger(answers)
    ) {
      malformed.push(index + (header ? 2 : 1))
      continue
    }
    rows.push({
      utc: cells[0],
      epoch,
      probe: cells[2],
      machine: cells[3],
      status: cells[4],
      latencyMs: latency,
      answers,
    })
  }
  return { rows, malformed, header }
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)
  return sorted[Math.max(0, index)]
}

export function judgeRelayLatency(
  rows: readonly JudgedRow[],
  overrides: Partial<typeof LATENCY_LIMITS> = {}
): LatencyVerdict {
  const limits = { ...LATENCY_LIMITS, ...overrides }
  const reasons: string[] = []
  const sorted = rows
    .flatMap((row) => (row.status === 'answered' && row.latencyMs !== null ? [row.latencyMs] : []))
    // flatMap built this array, so sorting it in place is the same result as `toSorted`.
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    .sort((left, right) => left - right)
  const stats: LatencyStats = {
    turns: rows.length,
    answered: sorted.length,
    p50Ms: quantile(sorted, 0.5),
    p95Ms: quantile(sorted, 0.95),
    maxMs: sorted.at(-1) ?? null,
    spanSeconds: rows.length > 1 ? rows[rows.length - 1].epoch - rows[0].epoch : 0,
  }
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].epoch <= rows[index - 1].epoch) {
      reasons.push(`row ${index + 1} is not later than the row before it`)
      return { verdict: 'fail', reasons, stats }
    }
  }
  for (const [index, row] of rows.entries()) {
    if (row.status !== 'answered')
      reasons.push(`turn ${index + 1} was not answered (${row.status})`)
    else if (row.answers !== 1) reasons.push(`turn ${index + 1} was answered ${row.answers} times`)
    else if (row.latencyMs !== null && row.latencyMs > limits.ceilingMs)
      reasons.push(`turn ${index + 1} took ${row.latencyMs} ms, over ${limits.ceilingMs} ms`)
  }
  for (let index = 1; index < rows.length; index += 1) {
    const gap = rows[index].epoch - rows[index - 1].epoch
    if (gap > 1.5 * limits.intervalSeconds)
      reasons.push(`no turn for ${gap} s before turn ${index + 1}`)
  }
  if (reasons.length > 0) return { verdict: 'fail', reasons, stats }
  if (stats.spanSeconds < limits.windowSeconds) {
    return {
      verdict: 'inconclusive',
      reasons: [`the turns span ${stats.spanSeconds} s, under ${limits.windowSeconds} s`],
      stats,
    }
  }
  return { verdict: 'pass', reasons: [], stats }
}

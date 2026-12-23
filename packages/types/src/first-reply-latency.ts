// Time to first visible agent reply (adea#449): the phases one turn passes through, a recorder
// that stamps them on a monotonic clock, and the summary a benchmark reports.
//
// Privacy: a trace holds an opaque turn key, enumerated dimensions and millisecond offsets, and
// nothing else. No call here takes prompt text, reply text, a path or a credential, so none can
// reach a trace. Traces stay in the process that recorded them; nothing here sends them anywhere.

/** In order. A spinner, an echo, a tool call or a placeholder is never `first_visible_text`. */
const FIRST_REPLY_PHASES = [
  'submit',
  'local_accepted',
  'accepted',
  'placement_ready',
  'worktree_ready',
  'harness_ready',
  'first_provider_text',
  'user_input_received',
  'first_received_text',
  'first_visible_text',
] as const

type FirstReplyPhase = (typeof FIRST_REPLY_PHASES)[number]

/** How the turn was started. Only enumerated or pattern-checked values: never free text. */
export type FirstReplyDimensions = Readonly<{
  /** `warm`: a live harness connection took the turn. `cold`: the harness was started for it. */
  start: 'warm' | 'cold' | 'unknown'
  checkout: 'existing' | 'new_worktree'
  host: 'local' | 'paired' | 'unknown'
  route: 'in_process' | 'local' | 'direct' | 'relay' | 'ssh' | 'unknown'
  /** Harness family (`claude-code`, `codex`, `fixture`, ...). */
  harness: string
  /** Provider-qualified model id, when the launch named one. */
  model?: string
}>

const FAMILY = /^[a-z][a-z0-9-]{0,31}$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/

/** Refuses anything that is not a known dimension value, so free text cannot ride along. */
export function checkFirstReplyDimensions(dimensions: FirstReplyDimensions): FirstReplyDimensions {
  const { start, checkout, host, route, harness, model } = dimensions
  if (start !== 'warm' && start !== 'cold' && start !== 'unknown')
    throw new TypeError('first reply: unknown start')
  if (checkout !== 'existing' && checkout !== 'new_worktree')
    throw new TypeError('first reply: unknown checkout')
  if (host !== 'local' && host !== 'paired' && host !== 'unknown')
    throw new TypeError('first reply: unknown host')
  if (!['in_process', 'local', 'direct', 'relay', 'ssh', 'unknown'].includes(route))
    throw new TypeError('first reply: unknown route')
  if (!FAMILY.test(harness)) throw new TypeError('first reply: harness is not a family id')
  if (model !== undefined && !MODEL.test(model))
    throw new TypeError('first reply: model is not a model id')
  return Object.freeze({ start, checkout, host, route, harness, ...(model ? { model } : {}) })
}

/** A stable label for one scenario: the dimensions that must match for samples to be compared. */
function firstReplyScenario(dimensions: FirstReplyDimensions): string {
  return [
    dimensions.harness,
    dimensions.model ?? 'default-model',
    dimensions.start,
    dimensions.checkout,
    dimensions.host,
    dimensions.route,
  ].join(' · ')
}

/**
 * `replied`: text was visible. `published`: a host-only trace ended when the host published the
 * first text event; the paint is the renderer's to measure. `failed` and `timeout` say what
 * stopped a turn short of text.
 */
type FirstReplyOutcome = 'replied' | 'published' | 'failed' | 'timeout'

export type FirstReplyTrace = Readonly<{
  key: string
  dimensions: FirstReplyDimensions
  /** Milliseconds after `submit` (which is 0), per phase reached. */
  marks: Readonly<Partial<Record<FirstReplyPhase, number>>>
  outcome: FirstReplyOutcome
  /** The phase that failed and the typed code it failed with; never a message. */
  failure?: Readonly<{ phase: FirstReplyPhase; code: string }>
}>

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/

export type FirstReplyRecorder = Readonly<{
  /** Opens a turn at `submit`. A key already open is restarted. */
  begin(key: string, dimensions: FirstReplyDimensions): void
  /** Sets dimensions learnt after `submit` (the harness, the model, whether it was warm). */
  describe(key: string, dimensions: Partial<FirstReplyDimensions>): void
  /** Stamps a phase once; a repeat or a phase on an unknown/closed turn is ignored. */
  mark(key: string, phase: FirstReplyPhase): void
  /**
   * Ends the turn as failed with its typed code, at `phase` or else the first phase it had not
   * reached. A failure is recorded, never folded into a slow success: placement, auth and
   * sandbox refusals stay visible.
   */
  fail(key: string, code: string, phase?: FirstReplyPhase): void
  /** Drops an open turn that turned out not to be one (a launch with no prompt). */
  discard(key: string): void
  /** Ends a host-only turn once the host published its first text event (`published`). */
  publish(key: string): void
  /** Ends a turn that never showed text within the caller's deadline. */
  timeout(key: string): void
  /** Whether a turn is open (begun and not ended). */
  open(key: string): boolean
  /** Ended traces, oldest first, at most `capacity`. */
  traces(): readonly FirstReplyTrace[]
  clear(): void
}>

/**
 * Records phases on a monotonic clock (`performance.now` by default; wall time is never used,
 * since it can step). Bounded: at most `capacity` ended traces and as many open ones.
 */
export function createFirstReplyRecorder(
  options: {
    now?: () => number
    capacity?: number
    /** Called with each trace as it ends, e.g. to append it to a local file. */
    onEnded?: (trace: FirstReplyTrace) => void
  } = {}
): FirstReplyRecorder {
  const now = options.now ?? (() => performance.now())
  const capacity = Math.max(1, options.capacity ?? 512)
  type Open = {
    dimensions: FirstReplyDimensions
    start: number
    marks: Partial<Record<FirstReplyPhase, number>>
  }
  const opened = new Map<string, Open>()
  const ended: FirstReplyTrace[] = []
  const end = (key: string, trace: Omit<FirstReplyTrace, 'key' | 'dimensions' | 'marks'>) => {
    const turn = opened.get(key)
    if (!turn) return
    opened.delete(key)
    const done: FirstReplyTrace = Object.freeze({
      key,
      dimensions: turn.dimensions,
      marks: Object.freeze({ ...turn.marks }),
      ...trace,
    })
    ended.push(done)
    if (ended.length > capacity) ended.splice(0, ended.length - capacity)
    try {
      options.onEnded?.(done)
    } catch {
      // A sink that cannot write costs the record, never the turn.
    }
  }
  return {
    begin(key, dimensions) {
      const checked = checkFirstReplyDimensions(dimensions)
      opened.delete(key)
      if (opened.size >= capacity) {
        const oldest = opened.keys().next().value
        if (oldest !== undefined) opened.delete(oldest)
      }
      opened.set(key, { dimensions: checked, start: now(), marks: { submit: 0 } })
    },
    mark(key, phase) {
      const turn = opened.get(key)
      if (!turn || turn.marks[phase] !== undefined) return
      turn.marks[phase] = Math.max(0, now() - turn.start)
      if (phase === 'first_visible_text') end(key, { outcome: 'replied' })
    },
    describe(key, dimensions) {
      const turn = opened.get(key)
      if (!turn) return
      try {
        turn.dimensions = checkFirstReplyDimensions({ ...turn.dimensions, ...dimensions })
      } catch {
        // A value that is not a known dimension is left out, never recorded.
      }
    },
    fail(key, code, phase) {
      const turn = opened.get(key)
      if (!turn) return
      const at =
        phase ??
        FIRST_REPLY_PHASES.find(
          (each) =>
            each !== 'local_accepted' &&
            each !== 'user_input_received' &&
            each !== 'first_received_text' &&
            turn.marks[each] === undefined
        )
      end(key, {
        outcome: 'failed',
        failure: {
          phase: at ?? 'first_visible_text',
          code: ERROR_CODE.test(code) ? code : 'unknown',
        },
      })
    },
    discard(key) {
      opened.delete(key)
    },
    publish(key) {
      if (opened.get(key)?.marks.first_provider_text === undefined) return
      end(key, { outcome: 'published' })
    },
    timeout(key) {
      end(key, { outcome: 'timeout' })
    },
    open: (key) => opened.has(key),
    traces: () => [...ended],
    clear() {
      opened.clear()
      ended.splice(0)
    },
  }
}

/** Nearest-rank percentile (the method the #414 tables use). `NaN` for no values. */
export function percentile(values: readonly number[], q: number): number {
  if (values.length === 0) return Number.NaN
  const sorted = values.toSorted((a, b) => a - b)
  const rank = Math.ceil((q / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!
}

export type PhaseSample = Readonly<{ phase: string; startMs: number; endMs: number }>

export type PhaseStats = Readonly<{ samples: number; p50: number; p95: number }>

/** Per phase name: sample count and nearest-rank p50/p95 of `endMs - startMs`. */
export function summarizePhaseSamples(
  samples: readonly PhaseSample[]
): Readonly<Record<string, PhaseStats>> {
  const byPhase = new Map<string, number[]>()
  for (const sample of samples) {
    const duration = sample.endMs - sample.startMs
    if (!Number.isFinite(duration) || duration < 0) continue
    const list = byPhase.get(sample.phase) ?? []
    list.push(duration)
    byPhase.set(sample.phase, list)
  }
  const out: Record<string, PhaseStats> = {}
  for (const [phase, values] of byPhase)
    out[phase] = {
      samples: values.length,
      p50: percentile(values, 50),
      p95: percentile(values, 95),
    }
  return out
}

export type FirstReplyScenarioSummary = Readonly<{
  scenario: string
  dimensions: FirstReplyDimensions
  samples: number
  replied: number
  failed: number
  timedOut: number
  /** Timeouts over all samples. */
  timeoutRate: number
  /** Submit to first visible text over turns with an observed visible reply. */
  total: PhaseStats
  /** Submit to first provider text over turns with an observed provider reply. */
  provider: PhaseStats
  /** Each phase from the phase reached before it; a phase not exercised has no row. */
  phases: readonly (Readonly<{ phase: FirstReplyPhase; from: FirstReplyPhase }> & PhaseStats)[]
  failures: Readonly<Record<string, number>>
}>

/** Groups traces by scenario and reports p50/p95, timeout rate and the phase breakdown. */
export function summarizeFirstReply(
  traces: readonly FirstReplyTrace[]
): readonly FirstReplyScenarioSummary[] {
  const groups = new Map<string, FirstReplyTrace[]>()
  for (const trace of traces) {
    // Imported receipts can contain invalid offsets. Do not count those as benchmarked turns.
    if (
      trace.marks.submit !== 0 ||
      (trace.outcome === 'replied' && trace.marks.first_visible_text === undefined) ||
      (trace.outcome === 'published' && trace.marks.first_provider_text === undefined) ||
      Object.values(trace.marks).some((offset) => !Number.isFinite(offset) || offset < 0)
    )
      continue
    const scenario = firstReplyScenario(trace.dimensions)
    const list = groups.get(scenario) ?? []
    list.push(trace)
    groups.set(scenario, list)
  }
  const summaries: FirstReplyScenarioSummary[] = []
  for (const [scenario, list] of groups) {
    const textTraces = list.filter(
      (trace) => trace.outcome === 'replied' || trace.outcome === 'published'
    )
    const segments: PhaseSample[] = []
    const totals: PhaseSample[] = []
    for (const trace of textTraces) {
      let previous: FirstReplyPhase = 'submit'
      // Renderer paint and transport observations can arrive out of logical order.
      // Group intervals between observed timestamps rather than dropping a negative interval.
      const observed = FIRST_REPLY_PHASES.slice(1)
        .filter((phase) => trace.marks[phase] !== undefined)
        .toSorted((left, right) => trace.marks[left]! - trace.marks[right]!)
      for (const phase of observed) {
        const at = trace.marks[phase]!
        segments.push({
          phase: `${previous}:${phase}`,
          startMs: trace.marks[previous] ?? 0,
          endMs: at,
        })
        previous = phase
      }
      const provider = trace.marks.first_provider_text
      if (provider !== undefined) totals.push({ phase: 'provider', startMs: 0, endMs: provider })
      const visible = trace.marks.first_visible_text
      if (trace.outcome === 'replied' && visible !== undefined)
        totals.push({ phase: 'visible', startMs: 0, endMs: visible })
    }
    const segmentStats = summarizePhaseSamples(segments)
    const totalStats = summarizePhaseSamples(totals)
    const unavailable = { samples: 0, p50: NaN, p95: NaN }
    const failures: Record<string, number> = {}
    for (const trace of list)
      if (trace.failure) {
        const label = `${trace.failure.phase}:${trace.failure.code}`
        failures[label] = (failures[label] ?? 0) + 1
      }
    const timedOut = list.filter((trace) => trace.outcome === 'timeout').length
    summaries.push({
      scenario,
      dimensions: list[0]!.dimensions,
      samples: list.length,
      replied: textTraces.filter((trace) => trace.outcome === 'replied').length,
      failed: list.filter((trace) => trace.outcome === 'failed').length,
      timedOut,
      timeoutRate: timedOut / list.length,
      total: totalStats['visible'] ?? unavailable,
      provider: totalStats['provider'] ?? unavailable,
      phases: FIRST_REPLY_PHASES.slice(1).flatMap((phase) =>
        FIRST_REPLY_PHASES.flatMap((from) => {
          const stats = segmentStats[`${from}:${phase}`]
          return stats ? [{ phase, from, ...stats }] : []
        })
      ),
      failures,
    })
  }
  return summaries
}

const ms = (value: number): string => (Number.isFinite(value) ? value.toFixed(2) : 'n/a')

/** A Markdown report: one totals table and one phase table per scenario. */
export function formatFirstReplyReport(summaries: readonly FirstReplyScenarioSummary[]): string {
  const lines = [
    '| Scenario | Samples | Visible replies | Failed | Timeout rate | Visible n | Visible p50 ms | Visible p95 ms | Provider n | Provider p50 ms | Provider p95 ms |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...summaries.map(
      (summary) =>
        `| ${summary.scenario} | ${summary.samples} | ${summary.replied} | ${summary.failed} | ${(summary.timeoutRate * 100).toFixed(1)}% | ${summary.total.samples} | ${ms(summary.total.p50)} | ${ms(summary.total.p95)} | ${summary.provider.samples} | ${ms(summary.provider.p50)} | ${ms(summary.provider.p95)} |`
    ),
  ]
  for (const summary of summaries) {
    lines.push(
      '',
      `### ${summary.scenario}`,
      '',
      '| Phase | From | Samples | p50 ms | p95 ms |',
      '| --- | --- | ---: | ---: | ---: |',
      ...summary.phases.map(
        (row) => `| ${row.phase} | ${row.from} | ${row.samples} | ${ms(row.p50)} | ${ms(row.p95)} |`
      )
    )
    const failures = Object.entries(summary.failures)
    if (failures.length > 0)
      lines.push(
        '',
        `Failures: ${failures.map(([label, count]) => `${label} ×${count}`).join(', ')}`
      )
  }
  return lines.join('\n')
}

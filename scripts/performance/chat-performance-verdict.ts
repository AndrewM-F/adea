/// <reference lib="es2023.array" />
// The chat transcript budgets of the Dev Runtime performance lane (#536) and their verdict.
// The measurement, which runs the transcript pipeline from packages/dev-view, is in
// scripts/performance/chat-performance-budgets.ts; this half has no product imports, so the unit lane can pin
// it (scripts/performance/chat-performance-verdict.test.ts).

/** The lane's long-task budget, the same one the files/diff budgets gate on. */
export const CHAT_INITIAL_GRAPH_BUDGET_MS = 50
export const CHAT_STREAM_DELTA_P95_BUDGET_MS = 50
/** One 60 Hz frame: the target a streamed delta should fit in. Reported, not gated (see chat-performance-budgets.ts). */
export const CHAT_STREAM_DELTA_FRAME_TARGET_MS = 16
export const CHAT_STREAM_DELTA_MAX_BUDGET_MS = 100
/**
 * A painted frame as the Dev chat runs it (accept, project, the incremental fold and the
 * presentation), p95 on the full window: one 60 Hz frame. Gated (#367).
 */
export const CHAT_FRAME_P95_BUDGET_MS = 16
/**
 * Turns the incremental fold builds anew for one streamed delta on a full window: the turn the
 * delta reaches and the oldest turn, which loses an event. More means the fold stopped reusing
 * turns; it is a count, so it does not depend on the machine (#367).
 */
export const CHAT_FRAME_REFOLDED_TURNS_BUDGET = 2

/** What the measurement reports to the verdict: the graph, one initial projection, and the deltas. */
export interface ChatTranscriptMeasurement {
  readonly windowEvents: number
  readonly initialRows: number
  readonly initialMs: number
  readonly deltaDurationsMs: readonly number[]
  /** Whole painted frames on the full window, with the incremental fold and the presentation. */
  readonly frameDurationsMs?: readonly number[]
  /** Per frame, the turns that were not the previous frame's objects. */
  readonly refoldedTurns?: readonly number[]
}

/** The verdict over measured timings. */
export interface ChatBudgetVerdict {
  readonly status: 'passed' | 'failed'
  readonly problems: readonly string[]
  readonly windowEvents: number
  readonly initialRows: number
  readonly initialGraphMs: number
  readonly initialGraphBudgetMs: number
  readonly streamedDeltas: number
  readonly streamDeltaP95Ms: number
  readonly streamDeltaMaxMs: number
  readonly streamDeltaP95BudgetMs: number
  readonly streamDeltaFrameTargetMs: number
  readonly streamDeltaFrameTargetMet: boolean
  readonly streamDeltaMaxBudgetMs: number
  readonly frames: number
  readonly frameP50Ms: number
  readonly frameP95Ms: number
  readonly frameMaxMs: number
  readonly frameP95BudgetMs: number
  readonly maxRefoldedTurns: number
  readonly refoldedTurnsBudget: number
  readonly notCovered: string
}

function percentile(values: readonly number[], fraction: number): number {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

/** The verdict over measured timings. */
export function judgeChatBudgets(measured: ChatTranscriptMeasurement): ChatBudgetVerdict {
  const p95 = percentile(measured.deltaDurationsMs, 0.95)
  const max = Math.max(0, ...measured.deltaDurationsMs)
  const problems: string[] = []
  if (measured.initialMs > CHAT_INITIAL_GRAPH_BUDGET_MS)
    problems.push(
      `chat initial graph took ${measured.initialMs.toFixed(1)}ms (budget ${CHAT_INITIAL_GRAPH_BUDGET_MS}ms)`
    )
  if (p95 > CHAT_STREAM_DELTA_P95_BUDGET_MS)
    problems.push(
      `streamed delta p95 ${p95.toFixed(2)}ms (budget ${CHAT_STREAM_DELTA_P95_BUDGET_MS}ms)`
    )
  if (max > CHAT_STREAM_DELTA_MAX_BUDGET_MS)
    problems.push(
      `slowest streamed delta ${max.toFixed(1)}ms (budget ${CHAT_STREAM_DELTA_MAX_BUDGET_MS}ms)`
    )
  const frames = measured.frameDurationsMs ?? []
  const frameP95 = percentile(frames, 0.95)
  if (frameP95 > CHAT_FRAME_P95_BUDGET_MS)
    problems.push(
      `painted frame p95 ${frameP95.toFixed(2)}ms (budget ${CHAT_FRAME_P95_BUDGET_MS}ms)`
    )
  const refolded = Math.max(0, ...(measured.refoldedTurns ?? []))
  if (refolded > CHAT_FRAME_REFOLDED_TURNS_BUDGET)
    problems.push(
      `a streamed frame refolded ${refolded} turns (budget ${CHAT_FRAME_REFOLDED_TURNS_BUDGET})`
    )
  return {
    status: problems.length ? 'failed' : 'passed',
    problems,
    windowEvents: measured.windowEvents,
    initialRows: measured.initialRows,
    initialGraphMs: Number(measured.initialMs.toFixed(2)),
    initialGraphBudgetMs: CHAT_INITIAL_GRAPH_BUDGET_MS,
    streamedDeltas: measured.deltaDurationsMs.length,
    streamDeltaP95Ms: Number(p95.toFixed(3)),
    streamDeltaMaxMs: Number(max.toFixed(3)),
    streamDeltaP95BudgetMs: CHAT_STREAM_DELTA_P95_BUDGET_MS,
    streamDeltaFrameTargetMs: CHAT_STREAM_DELTA_FRAME_TARGET_MS,
    streamDeltaFrameTargetMet: p95 <= CHAT_STREAM_DELTA_FRAME_TARGET_MS,
    streamDeltaMaxBudgetMs: CHAT_STREAM_DELTA_MAX_BUDGET_MS,
    frames: frames.length,
    frameP50Ms: Number(percentile(frames, 0.5).toFixed(3)),
    frameP95Ms: Number(frameP95.toFixed(3)),
    frameMaxMs: Number(Math.max(0, ...frames).toFixed(3)),
    frameP95BudgetMs: CHAT_FRAME_P95_BUDGET_MS,
    maxRefoldedTurns: refolded,
    refoldedTurnsBudget: CHAT_FRAME_REFOLDED_TURNS_BUDGET,
    notCovered:
      'browser layout and paint per delta (agent-view-streaming-performance.spec.ts) and the route module graph (start:check-bundle)',
  }
}

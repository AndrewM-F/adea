// The chat transcript budgets of the Dev Runtime performance lane (#536) and their verdict.
// The measurement, which runs the transcript pipeline from packages/dev-view, is in
// scripts/performance/chat-performance-budgets.mjs; this half has no product imports, so the unit lane can pin
// it (scripts/performance/chat-performance-verdict.test.ts).

/** The lane's long-task budget, the same one the files/diff budgets gate on. */
export const CHAT_INITIAL_GRAPH_BUDGET_MS = 50
export const CHAT_STREAM_DELTA_P95_BUDGET_MS = 50
/** One 60 Hz frame: the target a streamed delta should fit in. Reported, not gated (see chat-performance-budgets.mjs). */
export const CHAT_STREAM_DELTA_FRAME_TARGET_MS = 16
export const CHAT_STREAM_DELTA_MAX_BUDGET_MS = 100

function percentile(values, fraction) {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

/** The verdict over measured timings. */
export function judgeChatBudgets(measured) {
  const p95 = percentile(measured.deltaDurationsMs, 0.95)
  const max = Math.max(0, ...measured.deltaDurationsMs)
  const problems = []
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
    notCovered:
      'browser layout and paint per delta (agent-view-streaming-performance.spec.ts) and the route module graph (start:check-bundle)',
  }
}

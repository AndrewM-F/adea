// The chat transcript budgets' verdict (#536). The measurement itself runs in
// `bun run test:performance:dev-runtime`.
import { describe, expect, test } from 'bun:test'

import {
  CHAT_FRAME_P95_BUDGET_MS,
  CHAT_FRAME_REFOLDED_TURNS_BUDGET,
  CHAT_INITIAL_GRAPH_BUDGET_MS,
  CHAT_STREAM_DELTA_MAX_BUDGET_MS,
  CHAT_STREAM_DELTA_P95_BUDGET_MS,
  judgeChatBudgets,
} from './chat-performance-verdict.ts'

describe('the verdict', () => {
  const base = { windowEvents: 1_000, initialRows: 1_000 }

  test('within every budget passes, and the frame target is reported separately', () => {
    const fast = judgeChatBudgets({ ...base, initialMs: 10, deltaDurationsMs: [1, 2, 3] })
    expect(fast.status).toBe('passed')
    expect(fast.streamDeltaFrameTargetMet).toBe(true)
    const slowFrame = judgeChatBudgets({ ...base, initialMs: 10, deltaDurationsMs: [20, 20] })
    expect(slowFrame.status).toBe('passed')
    expect(slowFrame.streamDeltaFrameTargetMet).toBe(false)
  })

  test('each budget names itself when it is exceeded', () => {
    const slow = judgeChatBudgets({
      ...base,
      initialMs: CHAT_INITIAL_GRAPH_BUDGET_MS + 1,
      deltaDurationsMs: Array.from(
        { length: 20 },
        () => CHAT_STREAM_DELTA_P95_BUDGET_MS + 1
      ).concat(CHAT_STREAM_DELTA_MAX_BUDGET_MS + 1),
    })
    expect(slow.status).toBe('failed')
    expect(slow.problems).toHaveLength(3)
    expect(slow.problems[0]).toContain('initial graph')
    expect(slow.problems[1]).toContain('p95')
    expect(slow.problems[2]).toContain('slowest')
  })

  test('a painted frame is gated on its p95 and on how many turns it refolds', () => {
    const steady = judgeChatBudgets({
      ...base,
      initialMs: 10,
      deltaDurationsMs: [1],
      frameDurationsMs: [1, 2, 3],
      refoldedTurns: [1, CHAT_FRAME_REFOLDED_TURNS_BUDGET],
    })
    expect(steady.status).toBe('passed')
    expect(steady.frameP95Ms).toBe(3)
    expect(steady.maxRefoldedTurns).toBe(CHAT_FRAME_REFOLDED_TURNS_BUDGET)
    const slow = judgeChatBudgets({
      ...base,
      initialMs: 10,
      deltaDurationsMs: [1],
      frameDurationsMs: Array.from({ length: 20 }, () => CHAT_FRAME_P95_BUDGET_MS + 1),
      refoldedTurns: [CHAT_FRAME_REFOLDED_TURNS_BUDGET + 1],
    })
    expect(slow.status).toBe('failed')
    expect(slow.problems).toHaveLength(2)
    expect(slow.problems[0]).toContain('painted frame p95')
    expect(slow.problems[1]).toContain('refolded')
  })

  test('no deltas is not a crash', () => {
    expect(judgeChatBudgets({ ...base, initialMs: 1, deltaDurationsMs: [] }).streamDeltaP95Ms).toBe(
      0
    )
  })
})

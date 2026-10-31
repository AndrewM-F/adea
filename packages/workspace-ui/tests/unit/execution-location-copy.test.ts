import { describe, expect, test } from 'bun:test'

import {
  describeExecutionAttempt,
  describeExecutionHistory,
  executionLocationLabel,
  executionNodeLabel,
} from '../../src/execution-location-copy'
import type { ExecutionAttemptSummary, TaskExecutionLocation } from '@adea-ai/types'

const attempt = (over: Partial<ExecutionAttemptSummary>): ExecutionAttemptSummary => ({
  attempt: 1,
  change: 'initial',
  locationKind: 'local_device',
  recordedAt: '2026-10-06T00:00:00.000Z',
  runtimeNodeId: '00000000-0000-4000-8000-00000000abcd',
  ...over,
})

describe('execution-location copy (#671)', () => {
  test('an attempt on one of the member machines names the node', () => {
    const line = describeExecutionAttempt(
      attempt({ runtimeNodeId: '00000000-0000-4000-8000-00000000abcd' })
    )
    expect(line).toBe('Attempt 1 — Machine, node 00000000… (first attempt)')
    expect(executionNodeLabel('00000000-0000-4000-8000-00000000abcd')).toBe('node 00000000…')
  })

  test('a rerouted attempt shows both machines', () => {
    const execution: TaskExecutionLocation = {
      current: attempt({
        attempt: 2,
        change: 'authorized_reroute',
        runtimeNodeId: '11111111-0000-4000-8000-00000000beef',
      }),
      attempts: [
        attempt({ attempt: 1, runtimeNodeId: '00000000-0000-4000-8000-00000000abcd' }),
        attempt({
          attempt: 2,
          change: 'authorized_reroute',
          runtimeNodeId: '11111111-0000-4000-8000-00000000beef',
        }),
      ],
    }
    expect(describeExecutionHistory(execution)).toEqual([
      'Attempt 1 — Machine, node 00000000… (first attempt)',
      'Attempt 2 — Machine, node 11111111… (authorized reroute)',
    ])
  })

  test('a sticky retry is labeled, and the kind labels are stable', () => {
    expect(describeExecutionAttempt(attempt({ attempt: 2, change: 'sticky_retry' }))).toBe(
      'Attempt 2 — Machine, node 00000000… (sticky retry)'
    )
    expect(executionLocationLabel('local_device')).toBe('Machine')
  })
})

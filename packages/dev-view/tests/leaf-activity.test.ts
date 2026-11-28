// ADR 0011 leaf activity: a worktree leaf's sessions' runs map to
// needs_you / running / idle with the activity model's own state sets.
import { describe, expect, test } from 'bun:test'

import type { HarnessRun } from '@adea-ai/types/dev-runtime'

import { leafActivity } from '../src/resources/leaf-activity'

const run = (runtimeSessionId: string, state: HarnessRun['state']) => ({ runtimeSessionId, state })
const sessions = [{ id: 'session-a' }, { id: 'session-b' }]

describe('leafActivity', () => {
  test('a run awaiting input or approval needs you, ahead of running work', () => {
    expect(
      leafActivity([run('session-a', 'working'), run('session-b', 'awaiting_input')], sessions)
    ).toBe('needs_you')
    expect(leafActivity([run('session-a', 'awaiting_approval')], sessions)).toBe('needs_you')
  })

  test('resolving, starting, and working runs are running', () => {
    for (const state of ['resolving', 'starting', 'working'] as const)
      expect(leafActivity([run('session-b', state)], sessions)).toBe('running')
  })

  test('terminal runs, other sessions, and no runs are idle', () => {
    expect(leafActivity([], sessions)).toBe('idle')
    expect(
      leafActivity([run('session-a', 'completed'), run('session-b', 'failed')], sessions)
    ).toBe('idle')
    expect(leafActivity([run('session-z', 'awaiting_input')], sessions)).toBe('idle')
    expect(leafActivity([run('session-a', 'awaiting_input')], [])).toBe('idle')
  })

  // Live cert 2026-11-27 (dev session): a closed Pi session showed "Session completed" and a
  // "Needs you" badge. Its latest run had ended; an older run of it was still listed as waiting.
  test('a session whose latest run ended does not need you, whatever an older run says', () => {
    // The host lists runs newest first.
    expect(
      leafActivity([run('session-a', 'completed'), run('session-a', 'awaiting_input')], sessions)
    ).toBe('idle')
    expect(
      leafActivity(
        [
          { ...run('session-a', 'awaiting_input'), startedAt: '2026-11-28T00:00:00.000Z' },
          { ...run('session-a', 'completed'), startedAt: '2026-11-28T00:05:00.000Z' },
        ],
        sessions
      )
    ).toBe('idle')
    // A newer run that waits still needs you.
    expect(
      leafActivity([run('session-a', 'awaiting_input'), run('session-a', 'completed')], sessions)
    ).toBe('needs_you')
  })

  test('a completed, failed, cancelled or archived session never needs you', () => {
    for (const state of ['completed', 'failed', 'cancelled', 'archived'])
      expect(leafActivity([run('session-a', 'awaiting_input')], [{ id: 'session-a', state }])).toBe(
        'idle'
      )
    expect(
      leafActivity([run('session-a', 'awaiting_input')], [{ id: 'session-a', state: 'active' }])
    ).toBe('needs_you')
  })
})

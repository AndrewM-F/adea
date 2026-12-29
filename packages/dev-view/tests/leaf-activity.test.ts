// ADR 0011 leaf activity: a worktree leaf's sessions' runs map to
// needs_you / running / idle with the activity model's own state sets.
import { describe, expect, test } from 'bun:test'

import type { HarnessRun } from '@adea-ai/types/dev-runtime'

import { leafActivity, leafActivityDetail } from '../src/resources/leaf-activity'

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

  // An agent launched alongside runs beside the session's own; ending it ends nothing else.
  test('a newer agent launched alongside that ended does not hide the session’s own agent', () => {
    const beside = {
      ...run('session-a', 'completed'),
      id: 'run-beside',
      terminalId: 'terminal-2',
      alongside: true,
      startedAt: '2026-11-28T00:05:00.000Z',
    }
    const own = (state: HarnessRun['state']) => ({
      ...run('session-a', state),
      id: 'run-own',
      startedAt: '2026-11-28T00:00:00.000Z',
    })
    expect(leafActivity([beside, own('working')], sessions)).toBe('running')
    expect(leafActivity([beside, own('awaiting_input')], sessions)).toBe('needs_you')
    // The same terminal's older run is still superseded by its newer one.
    const older = { ...beside, id: 'run-older', startedAt: '2026-11-28T00:01:00.000Z' }
    expect(leafActivity([beside, { ...older, state: 'awaiting_input' }], sessions)).toBe('idle')
  })

  test('a terminal agent working on its own counts, beside the session’s launched run', () => {
    const terminals = [
      {
        id: 'terminal-own',
        runtimeSessionId: 'session-a',
        state: 'running',
        agentStatus: { state: 'working', app: 'pi' },
      },
      {
        id: 'terminal-manual',
        runtimeSessionId: 'session-a',
        state: 'running',
        agentStatus: { state: 'working', app: 'pi' },
      },
    ]
    const own = {
      ...run('session-a', 'working'),
      id: 'run-own',
      terminalId: 'terminal-own',
      startedAt: '2026-12-29T00:00:00.000Z',
    }
    expect(leafActivityDetail([own], sessions, terminals)).toEqual({
      activity: 'running',
      running: 2,
    })
    // A terminal that reports working with no run of its own still counts as one agent.
    expect(leafActivityDetail([], [{ id: 'session-a' }], [terminals[1]!])).toEqual({
      activity: 'running',
      running: 1,
    })
    // A terminal agent that reports working is not idle while its run lags on awaiting input.
    expect(
      leafActivityDetail(
        [{ ...run('session-a', 'awaiting_input'), terminalId: 'terminal-own' }],
        [{ id: 'session-a', hasActivity: true }],
        [terminals[0]!, terminals[1]!]
      )
    ).toEqual({ activity: 'running', running: 2 })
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

  // Feedback 2026-12-02: every new session showed "1 needs you". The default agent each new
  // session starts waits for its first message (awaiting_input) before anything has happened.
  test('an agent waiting for the first message of an untouched session is idle, not a request', () => {
    const fresh = [{ id: 'session-a', state: 'active', hasActivity: false }]
    expect(leafActivityDetail([run('session-a', 'awaiting_input')], fresh)).toEqual({
      activity: 'idle',
      running: 0,
    })
    // An approval always needs the person, from the first moment.
    expect(leafActivityDetail([run('session-a', 'awaiting_approval')], fresh)).toEqual({
      activity: 'needs_you',
      need: 'approval',
      running: 0,
    })
    // Once the session has had activity, the agent waiting means it is the person's turn.
    expect(
      leafActivityDetail(
        [run('session-a', 'awaiting_input')],
        [{ id: 'session-a', state: 'active', hasActivity: true }]
      )
    ).toEqual({ activity: 'needs_you', need: 'reply', running: 0 })
    // A host that does not track activity keeps the old reading.
    expect(leafActivity([run('session-a', 'awaiting_input')], [{ id: 'session-a' }])).toBe(
      'needs_you'
    )
  })
})

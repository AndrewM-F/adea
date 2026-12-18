// adea#394: the host's recheck before a session's idle agent is put to sleep. Every fact the client
// planned on is read again; anything that moved refuses, and only a finished terminal agent that can
// reopen its conversation sleeps.
import { describe, expect, test } from 'bun:test'

import {
  SLEEP_IDLE_MIN_MS,
  sessionSleepRefusal,
  type SessionSleepFacts,
} from '../shell/src/dev-runtime/harness/session-sleep'
import type { HarnessRun, RuntimeSession } from '../../../packages/types/src/dev-runtime'

const scope = { accountId: 'acct', workspaceId: 'ws', runtimeNodeId: 'node' }
const NOW = Date.parse('2026-12-15T12:00:00.000Z')

const session: RuntimeSession = {
  id: 'rs_1',
  scope,
  projectId: 'p',
  repoId: 'r',
  worktreeId: 'w',
  lifecycle: 'active',
  archived: false,
  hasActivity: true,
  projection: 'terminal_fallback',
  generation: 3,
  version: 7,
}

const run: HarnessRun = {
  id: 'run_1',
  scope,
  runtimeSessionId: 'rs_1',
  installationId: 'inst_claude',
  agentProfile: { id: 'default', version: 1 },
  terminalId: 'term_1',
  terminalGeneration: 1,
  nativeConversationId: '0b8a5c1e-4f7d-4a51-9c39-5f0f6a2d1b11',
  state: 'awaiting_input',
  generation: 3,
  version: 5,
}

function facts(overrides: Partial<SessionSleepFacts> = {}): SessionSleepFacts {
  return {
    session,
    run,
    expected: { generation: 3, harnessRunId: 'run_1', runVersion: 5 },
    reason: 'idle',
    idleAfterMs: 30 * 60_000,
    now: NOW,
    lastActivityAt: NOW - 31 * 60_000,
    otherActiveRuns: 0,
    terminalAlive: true,
    terminalStatus: 'done',
    externalViewers: 0,
    structuredLaneOpen: false,
    resumable: true,
    ...overrides,
  }
}

describe('session sleep recheck (adea#394)', () => {
  test('a finished, idle, resumable terminal agent may sleep', () => {
    expect(sessionSleepRefusal(facts())).toBeUndefined()
    expect(sessionSleepRefusal(facts({ reason: 'manual', lastActivityAt: NOW }))).toBeUndefined()
  })

  test('identity that moved between plan and commit cancels the sleep', () => {
    expect(sessionSleepRefusal(facts({ session: { ...session, generation: 4 } }))?.code).toBe(
      'stale_generation'
    )
    expect(sessionSleepRefusal(facts({ run: { ...run, version: 6 } }))?.code).toBe('stale_version')
    expect(sessionSleepRefusal(facts({ run: { ...run, id: 'run_2' } }))?.code).toBe('stale_version')
    // A turn that started since the plan: the person is told the agent is busy (device check,
    // Dec 18: "the agent changed since the session was planned to sleep").
    expect(
      sessionSleepRefusal(facts({ run: { ...run, version: 6, state: 'working' } }))?.message
    ).toBe('the agent is busy')
    expect(sessionSleepRefusal(facts({ run: undefined }))?.code).toBe('not_found')
    expect(
      sessionSleepRefusal(facts({ run: { ...run, runtimeSessionId: 'rs_other' } }))?.code
    ).toBe('not_found')
  })

  test('running, waiting and child-active sessions never sleep', () => {
    for (const state of ['working', 'starting', 'resolving', 'awaiting_approval'] as const)
      expect(sessionSleepRefusal(facts({ run: { ...run, state } }))?.code).toBe('invalid_state')
    expect(
      sessionSleepRefusal(
        facts({
          run: {
            ...run,
            pendingApprovals: [
              {
                requestId: 'q',
                requestEventId: 'e',
                generation: 3,
              } as unknown as NonNullable<HarnessRun['pendingApprovals']>[number],
            ],
          },
        })
      )?.code
    ).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ otherActiveRuns: 1 }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ run: { ...run, alongside: true } }))?.code).toBe(
      'invalid_state'
    )
    expect(sessionSleepRefusal(facts({ terminalStatus: 'blocked' }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ terminalStatus: 'working' }))?.code).toBe('invalid_state')
  })

  test('externally driven, unconfirmed and non-resumable sessions never sleep', () => {
    expect(sessionSleepRefusal(facts({ externalViewers: 1 }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ structuredLaneOpen: true }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ terminalAlive: undefined }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ terminalAlive: false }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ resumable: false }))?.code).toBe('capability_unavailable')
    const { terminalId: _terminal, ...chatRun } = run
    expect(sessionSleepRefusal(facts({ run: chatRun }))?.code).toBe('capability_unavailable')
  })

  test('recent input or a short idle time keeps an idle sleep from committing', () => {
    expect(sessionSleepRefusal(facts({ lastActivityAt: NOW - 5_000 }))?.message).toBe(
      'the session was used recently'
    )
    expect(sessionSleepRefusal(facts({ lastActivityAt: undefined }))?.code).toBe('invalid_state')
    expect(sessionSleepRefusal(facts({ idleAfterMs: SLEEP_IDLE_MIN_MS - 1 }))?.code).toBe(
      'invalid_state'
    )
  })

  test('archived, asleep and never-prompted sessions are refused', () => {
    expect(sessionSleepRefusal(facts({ session: { ...session, archived: true } }))?.code).toBe(
      'invalid_state'
    )
    expect(
      sessionSleepRefusal(
        facts({
          session: {
            ...session,
            sleep: { harnessRunId: 'run_0', sleptAt: '2026-12-15T11:00:00.000Z', reason: 'idle' },
          },
        })
      )?.message
    ).toBe('the session is already asleep')
    expect(sessionSleepRefusal(facts({ session: { ...session, hasActivity: false } }))?.code).toBe(
      'invalid_state'
    )
  })
})

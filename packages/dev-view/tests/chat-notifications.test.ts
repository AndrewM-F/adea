import { describe, expect, test } from 'bun:test'
import type { HarnessRun, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'

import { deriveChatNotifications, publishChatNotifications } from '../src/chat/notifications'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const session: RuntimeSession = {
  id: 'session-1',
  scope: SCOPE,
  projectId: 'project-1',
  repoId: 'repo-1',
  worktreeId: 'worktree-1',
  displayName: 'Deploy /Users/example/private token_sk-secret-value',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 1,
  version: 1,
}

function run(state: HarnessRun['state'], version = 2): HarnessRun {
  return {
    id: 'run-1',
    scope: SCOPE,
    runtimeSessionId: session.id,
    installationId: 'installation-1',
    agentProfile: { id: 'profile-1', version: 1, displayName: 'Agent', capabilityPolicyVersion: 1 },
    state,
    generation: 1,
    version,
    startedAt: '2026-09-22T10:00:00.000Z',
  }
}

function notificationTitle(displayName: string): string | undefined {
  return deriveChatNotifications({
    currentRuns: [run('completed')],
    previousRuns: [run('working', 1)],
    sessions: [{ ...session, displayName }],
    windowFocused: false,
  })[0]?.title
}

/** The kinds told when a run goes from `before` to `current`. */
const told = (current: object, before: object) =>
  deriveChatNotifications({
    currentRuns: [{ ...run('awaiting_input'), ...current }],
    previousRuns: [{ ...run('working', 1), ...before }],
    sessions: [session],
    windowFocused: false,
  }).map(({ kind }) => kind)

describe('deriveChatNotifications', () => {
  test('emits only canonical state transitions with redacted generic bodies', () => {
    const notifications = deriveChatNotifications({
      currentRuns: [run('awaiting_approval')],
      previousRuns: [run('working', 1)],
      sessions: [session],
      windowFocused: false,
    })
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({
      kind: 'awaiting_approval',
      runtimeSessionId: session.id,
      body: 'Conversation needs approval',
    })
    expect(notifications[0]?.title).toContain('[private path]')
    expect(notifications[0]?.title).toContain('[secret redacted]')
    expect(JSON.stringify(notifications[0])).not.toContain('secret-value')
  })

  test('preserves ordinary titles, fallbacks and the existing title limit', () => {
    expect(notificationTitle('  Build release  ')).toBe('Build release')
    expect(notificationTitle('   ')).toBe('Conversation session-')
    expect(notificationTitle('x'.repeat(121))).toBe('x'.repeat(120))
  })

  test('redacts complete PEM blocks while preserving surrounding title text', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nfixture-private-value\n-----END PRIVATE KEY-----'
    expect(notificationTitle(`Build ${pem} then ${pem} done`)).toBe(
      'Build [secret redacted] then [secret redacted] done'
    )
  })

  test('redacts incomplete and malformed PEM blocks without leaking their tail', () => {
    for (const ending of [
      '',
      '-----END ',
      '-----END PRIVATE-KEY-----',
      '-----END PRIVATE KEY---',
      '-----END CERTIFICATE-----tail-secret',
    ]) {
      expect(
        notificationTitle(`Build -----BEGIN PRIVATE KEY-----fixture-private-value${ending}`)
      ).toBe('Build [secret redacted]')
    }
  })

  test('handles many unmatched PEM opening delimiters without backtracking', () => {
    expect(notificationTitle(`Build ${'-----BEGIN ,-----'.repeat(100_000)}`)).toBe(
      'Build [secret redacted]'
    )
    const longLabel = 'PRIVATE '.repeat(100_000)
    expect(
      notificationTitle(`-----BEGIN ${longLabel}-----private-----END ${longLabel}----- done`)
    ).toBe('[secret redacted] done')
  })

  test('suppresses focused or authority-owned transitions and initial snapshots', () => {
    const input = {
      currentRuns: [run('completed')],
      previousRuns: [run('working', 1)],
      sessions: [session],
      windowFocused: true,
      focusedSessionId: session.id,
    }
    expect(deriveChatNotifications(input)).toEqual([])
    expect(
      deriveChatNotifications({
        ...input,
        windowFocused: false,
        focusedSessionId: undefined,
        authoritySessionId: session.id,
      })
    ).toEqual([])
    expect(
      deriveChatNotifications({
        ...input,
        windowFocused: false,
        focusedSessionId: undefined,
        previousRuns: [],
      })
    ).toEqual([])
  })

  test('reports failed runs, and delivers only the kinds the person turned on', () => {
    const input = {
      currentRuns: [run('failed')],
      previousRuns: [run('working', 1)],
      sessions: [session],
      windowFocused: false,
    }
    expect(deriveChatNotifications(input)).toMatchObject([
      { kind: 'failed', body: 'Conversation hit an error' },
    ])
    expect(deriveChatNotifications({ ...input, enabledKinds: new Set(['completed']) })).toEqual([])
    expect(deriveChatNotifications({ ...input, enabledKinds: new Set(['failed']) })).toHaveLength(1)
    expect(deriveChatNotifications({ ...input, enabledKinds: new Set() })).toEqual([])
  })

  test('a finished turn is told as finished, an open question as a question', () => {
    expect(told({}, {})).toEqual(['awaiting_input'])
    expect(told({ turn: 'finished' }, {})).toEqual(['completed'])
    // The person stopped it, or only started it.
    expect(told({ turn: 'stopped' }, {})).toEqual([])
    expect(told({ turn: 'finished' }, { state: 'starting' })).toEqual([])
    // The program of a session whose turn was told already ends.
    expect(told({ state: 'completed' }, { state: 'awaiting_input', turn: 'finished' })).toEqual([])
  })

  test('publishes through an injected sink without retaining notification state', () => {
    const seen: string[] = []
    const count = publishChatNotifications(
      {
        currentRuns: [run('completed')],
        previousRuns: [run('working', 1)],
        sessions: [session],
        windowFocused: false,
      },
      (notification) => seen.push(notification.id)
    )
    expect(count).toBe(1)
    expect(seen).toHaveLength(1)
  })
})

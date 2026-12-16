// The Dev companion's reads (adea#407): sessions as the page shows them, what needs the person
// first, and terminal output that can neither act on the page nor hide text.
import { describe, expect, test } from 'bun:test'

import type { LocalRuntimeSession, TerminalRecord } from '@adea-ai/types/dev-runtime'
import {
  isStale,
  plainTerminalText,
  RemoteDevError,
  remoteDevApprovals,
  remoteDevCheckouts,
  remoteDevSessions,
  STALE_AFTER_MS,
} from '../src/lib/remote-dev'

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' } as never

const session = (id: string, extra: Partial<LocalRuntimeSession> = {}): LocalRuntimeSession => ({
  id,
  scope,
  projectId: 'p',
  repoId: 'r',
  worktreeId: `wt-${id}`,
  lifecycle: 'active',
  archived: false,
  projection: 'terminal_fallback',
  generation: 1,
  version: 1,
  ...extra,
})

const terminal = (id: string, sessionId: string, extra: Partial<TerminalRecord> = {}) =>
  ({
    id,
    scope,
    runtimeSessionId: sessionId,
    worktreeId: `wt-${sessionId}`,
    sidecarId: 's',
    processRecordId: 'p',
    state: 'running',
    health: 'healthy',
    lastSeq: '120',
    generation: 3,
    ...extra,
  }) as TerminalRecord

describe('sessions', () => {
  test('a session waiting on the person comes first, with what it said', () => {
    const rows = remoteDevSessions(
      [
        session('done', { lifecycle: 'completed', displayName: 'Old' }),
        session('busy', { displayName: 'Busy' }),
        session('ask', { displayName: 'Asks', terminalId: 't-ask' }),
        session('gone', { archived: true }),
      ],
      [
        terminal('t-busy', 'busy', { agentStatus: { state: 'working' } }),
        terminal('t-ask', 'ask', {
          agentStatus: { state: 'blocked', kind: 'permission', message: 'Allow Bash?' },
        }),
      ],
      [{ id: 'wt-busy', branchRef: 'refs/heads/feat/x' }]
    )
    expect(rows.map((row) => row.id)).toEqual(['ask', 'busy', 'done'])
    expect(rows[0]).toMatchObject({ need: 'permission', needMessage: 'Allow Bash?' })
    expect(rows[0]!.terminal).toEqual({ id: 't-ask', generation: 3, lastSeq: '120', running: true })
    expect(rows[1]).toMatchObject({ working: true, branch: 'feat/x' })
    expect(rows[2]!.terminal).toBeUndefined()
  })

  test('an exited terminal is not offered for output or Stop', () => {
    const rows = remoteDevSessions([session('s')], [terminal('t', 's', { state: 'exited' })])
    expect(rows[0]!.terminal).toBeUndefined()
  })
})

describe('terminal output', () => {
  const ESC = String.fromCharCode(27)
  const BEL = String.fromCharCode(7)
  test('drops colours, titles, hyperlinks and clipboard writes', () => {
    const raw =
      `${ESC}[1;32mok${ESC}[0m\n` +
      `${ESC}]0;title${BEL}${ESC}]52;c;ZXZpbA==${BEL}` +
      `${ESC}]8;;https://evil.test${ESC}\\link${ESC}]8;;${ESC}\\\n`
    expect(plainTerminalText(raw)).toBe('ok\nlink\n')
  })
  test('a carriage return redraws the line and hidden controls vanish', () => {
    expect(plainTerminalText('50%\r100%\r\ndone' + String.fromCharCode(0) + '\n')).toBe(
      '100%\ndone\n'
    )
  })
})

test('a read older than a minute is stale', () => {
  expect(isStale({ readAt: 1_000 }, 1_000 + STALE_AFTER_MS + 1)).toBe(true)
  expect(isStale({ readAt: 1_000 }, 2_000)).toBe(false)
  expect(isStale({})).toBe(true)
})

const pending = (requestId: string, requestedAt: string) => ({
  requestId,
  requestEventId: `event-${requestId}`,
  generation: 3,
  prompt: `Run ${requestId}`,
  effectDigest: `sha256:${requestId}`,
  requestedAt,
})

const tree = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    projectId: 'p',
    repoId: 'r',
    canonicalRoot: `/Users/sam/code/${id}`,
    archived: false,
    lifecycle: 'ready',
    ...extra,
  }) as never

describe('remote control of a session', () => {
  test('a session carries the generation every change names', () => {
    expect(remoteDevSessions([session('s', { generation: 4 })], [])[0]!.generation).toBe(4)
  })

  test('only this session’s prompts, oldest first, with the run, digest and generation to answer', () => {
    const approvals = remoteDevApprovals(
      [
        {
          id: 'run-1',
          runtimeSessionId: 's',
          pendingApprovals: [pending('b', '2026-12-15T10:02:00Z')],
        },
        {
          id: 'run-2',
          runtimeSessionId: 'other',
          pendingApprovals: [pending('x', '2026-12-15T10:00:00Z')],
        },
        {
          id: 'run-3',
          runtimeSessionId: 's',
          pendingApprovals: [pending('a', '2026-12-15T10:01:00Z')],
        },
        { id: 'run-4', runtimeSessionId: 's' },
      ],
      's'
    )
    expect(approvals).toEqual([
      {
        harnessRunId: 'run-3',
        requestId: 'a',
        generation: 3,
        prompt: 'Run a',
        effectDigest: 'sha256:a',
        requestedAt: '2026-12-15T10:01:00Z',
      },
      {
        harnessRunId: 'run-1',
        requestId: 'b',
        generation: 3,
        prompt: 'Run b',
        effectDigest: 'sha256:b',
        requestedAt: '2026-12-15T10:02:00Z',
      },
    ])
  })

  test('a new session starts only in a ready checkout, named as the machine names it', () => {
    expect(
      remoteDevCheckouts([
        tree('web', { branchRef: 'refs/heads/main' }),
        tree('api', { title: 'API service' }),
        tree('old', { archived: true }),
        tree('new', { lifecycle: 'creating' }),
      ])
    ).toEqual([
      { worktreeId: 'api', projectId: 'p', repoId: 'r', label: 'API service' },
      { worktreeId: 'web', projectId: 'p', repoId: 'r', label: 'web', branch: 'main' },
    ])
  })

  test('a refusal keeps the machine’s code, so a stale session or queue says to look again', () => {
    expect(new RemoteDevError('moved', { code: 'stale_generation' }).code).toBe('stale_generation')
    expect(new RemoteDevError('no detail').code).toBeUndefined()
  })
})

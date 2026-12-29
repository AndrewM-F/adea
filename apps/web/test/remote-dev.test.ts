// The Dev companion's reads (adea#407): sessions as the page shows them, what needs the person
// first, and terminal output that can neither act on the page nor hide text.
import { describe, expect, mock, test } from 'bun:test'

import type { LocalRuntimeSession, TerminalRecord, Worktree } from '@adea-ai/types/dev-runtime'
import {
  isStale,
  readRemoteCheckouts,
  RemoteDevError,
  remoteDevAgents,
  remoteDevApprovals,
  remoteDevCheckouts,
  remoteDevSessions,
  startRemoteSession,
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

  test('what a harness asked the machine shows too, when its terminal says nothing of it', () => {
    const ask = { requestedAt: '2026-12-29T10:00:00.000Z' }
    const rows = remoteDevSessions(
      [session('busy'), session('allow'), session('question')],
      [
        terminal('t-busy', 'busy', { agentStatus: { state: 'working' } }),
        terminal('t-allow', 'allow'),
      ],
      [],
      [
        { runtimeSessionId: 'question', pendingQuestion: { prompt: 'Which port?', ...ask } },
        { runtimeSessionId: 'allow', pendingApprovals: [pending('npm test', ask.requestedAt)] },
        // Its own request shows elsewhere: a run that holds none asks for nothing here.
        { runtimeSessionId: 'busy' },
      ]
    )
    expect(rows.at(-1)!.id).toBe('busy')
    expect(rows.at(-1)!.need).toBeUndefined()
    expect(rows.find((row) => row.id === 'allow')).toMatchObject({
      need: 'permission',
      needMessage: 'Run npm test',
    })
    expect(rows.find((row) => row.id === 'question')).toMatchObject({
      need: 'question',
      needMessage: 'Which port?',
    })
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
      { worktreeId: 'api', projectId: 'p', repoId: 'r', label: 'API service', primary: false },
      {
        worktreeId: 'web',
        projectId: 'p',
        repoId: 'r',
        label: 'web',
        primary: false,
        branch: 'main',
      },
    ])
  })

  test('a refusal keeps the machine’s code, so a stale session or queue says to look again', () => {
    expect(new RemoteDevError('moved', { code: 'stale_generation' }).code).toBe('stale_generation')
    expect(new RemoteDevError('no detail').code).toBeUndefined()
  })
})

const foundAgent = (id: string, health: string, code: string) =>
  ({
    id,
    family: id,
    displayName: id,
    health,
    eligibility: { eligible: false, blockers: [{ code, message: `${id} is blocked` }] },
  }) as never

test('an agent the machine has found but not run yet can be started; a signed-out or broken one cannot', () => {
  const rows = remoteDevAgents([
    foundAgent('broken', 'unhealthy', 'unavailable'),
    foundAgent('signed-out', 'healthy', 'auth_required'),
    foundAgent('unchecked', 'degraded', 'unavailable'),
  ])
  expect(rows.map((row) => [row.name, row.blocked])).toEqual([
    ['unchecked', undefined],
    ['broken', 'broken is blocked'],
    ['signed-out', 'signed-out is blocked'],
  ])
})

test('a machine with more worktrees than one page holds shows them all, without the archived ones', async () => {
  const trees = Array.from(
    { length: 230 },
    (_, index) =>
      ({
        id: `wt-${index}`,
        projectId: 'p',
        repoId: 'r',
        title: `Tree ${index}`,
        canonicalRoot: `/w/${index}`,
        headRef: 'main',
        archived: index < 110,
        lifecycle: index < 110 ? 'archived' : 'ready',
      }) as unknown as Worktree
  )
  await mock.module('@adea-ai/workspace-ui/machine-relay', () => ({
    createAccountPeerLink: async () => ({
      machines: async () => [],
      // The page the machine's own `dev.worktree.list` answers with.
      send: async (
        _machineId: string,
        request: { body: { archived?: boolean; cursor?: string; limit: number } }
      ) => {
        const { archived, cursor, limit } = request.body
        const listed = trees.filter((one) => archived === undefined || one.archived === archived)
        const start = Number(cursor ?? 0)
        const items = listed.slice(start, start + limit)
        const more = start + limit < listed.length
        const value = { items, ...(more ? { nextCursor: String(start + limit) } : {}) }
        return { kind: 'answered', status: 200, body: { ok: true, value } }
      },
    }),
  }))
  const checkouts = await readRemoteCheckouts('w', { machineId: 'account:n', name: 'Studio' })
  expect(checkouts).toHaveLength(120)
  expect(checkouts.some((checkout) => checkout.worktreeId === 'wt-229')).toBe(true)
})

const ok = (value: unknown) => ({ kind: 'answered', status: 200, body: { ok: true, value } })

/** Starts a shell in a checkout on a machine that answers the launch with `code`. */
async function refusedStart(input: { code: string; primary: boolean; others?: string[] }) {
  const asked: string[] = []
  await mock.module('@adea-ai/workspace-ui/machine-relay', () => ({
    createAccountPeerLink: async () => ({
      machines: async () => [],
      send: async (_machineId: string, request: { operation: string }) => {
        asked.push(request.operation)
        if (request.operation === 'dev.session.create')
          return ok(session('new', { worktreeId: 'tree', lifecycle: 'preparing' }))
        if (request.operation === 'dev.session.list')
          return ok({
            items: [
              session('new', { worktreeId: 'tree' }),
              ...(input.others ?? []).map((id) => session(id, { worktreeId: 'tree' })),
            ],
          })
        if (request.operation === 'dev.terminal.create')
          return {
            kind: 'answered',
            status: 200,
            body: { ok: false, error: { code: input.code, retryable: false, message: 'No.' } },
          }
        return ok({})
      },
    }),
  }))
  const checkout = {
    worktreeId: 'tree',
    projectId: 'p',
    repoId: 'r',
    label: 'Tree',
    primary: input.primary,
  }
  await expect(
    startRemoteSession(
      crypto.randomUUID(),
      { machineId: 'account:n', name: 'Studio' },
      {
        checkout,
        agent: 'shell',
        requestKey: 'key',
        onTakenBack: () => asked.push('spent'),
      }
    )
  ).rejects.toThrow('No.')
  return asked.slice(asked.indexOf('dev.terminal.create') + 1)
}

describe('a session whose start is refused', () => {
  test('is taken back from the project checkout', async () => {
    expect(await refusedStart({ code: 'invalid_state', primary: true })).toEqual([
      'dev.session.archive',
      'spent',
      'dev.session.delete',
      'spent',
    ])
  })

  test('never takes a worktree with it that was there before', async () => {
    expect(await refusedStart({ code: 'invalid_state', primary: false })).toEqual([
      'dev.session.list',
    ])
    expect(
      await refusedStart({ code: 'invalid_state', primary: false, others: ['older'] })
    ).toEqual(['dev.session.list', 'dev.session.archive', 'spent', 'dev.session.delete', 'spent'])
  })

  test('stays when the machine may have started it', async () => {
    expect(await refusedStart({ code: 'remote_unavailable', primary: true })).toEqual([])
  })
})

import { describe, expect, test } from 'bun:test'
import type {
  GitHubPullRequestSummary,
  HarnessRun,
  RuntimeSession,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import {
  answerHomeHarnessApproval,
  homeApprovalHeadline,
  homeAttentionItems,
  homeNeedHeadline,
  homeProjectNames,
  homePullRequestRows,
  homeRecentRows,
  homeRunningRows,
} from '../src/home-sources'
import { reportTerminalAgent } from '../src/terminal/running-agents'

const NOW = Date.parse('2026-11-13T12:00:00Z')

const run = (
  runtimeSessionId: string,
  state: HarnessRun['state'],
  startedAt = '2026-11-13T11:48:00Z',
  finishedAt?: string
) =>
  ({
    id: `run-${runtimeSessionId}-${state}`,
    runtimeSessionId,
    agentProfile: { displayName: 'Claude Code' },
    state,
    startedAt,
    ...(finishedAt ? { finishedAt } : {}),
  }) as unknown as HarnessRun

const catalog = {
  sessions: [
    { id: 's1', projectId: 'p1', worktreeId: 'w1', displayName: 'Usage store refactor' },
    { id: 's2', projectId: 'p1', worktreeId: 'w2' },
  ] as unknown as RuntimeSession[],
  worktrees: [
    { id: 'w1', branchRef: 'refs/heads/feat/usage-store' },
    { id: 'w2', title: 'Sidebar overflow fix', headRef: 'fix/sidebar' },
  ] as unknown as Worktree[],
  projectName: (id: string) => (id === 'p1' ? 'adea' : undefined),
}

describe('running and recent sessions', () => {
  test('running rows show title, project · branch, elapsed and a live accent dot', () => {
    expect(homeRunningRows([run('s1', 'working')], catalog, NOW)).toEqual([
      {
        id: 's1',
        title: 'Usage store refactor',
        detail: 'adea · feat/usage-store',
        status: 'Working',
        tone: 'accent',
        live: true,
        meta: '12m',
      },
    ])
  })

  test('a terminal agent that says it is working counts as running, with or without a run', () => {
    const claudeRun = { ...run('s1', 'awaiting_input'), terminalId: 't1' } as unknown as HarnessRun
    const terminals = [
      { id: 't1', runtimeSessionId: 's1', state: 'running', agentStatus: { state: 'working' } },
      {
        id: 't2',
        runtimeSessionId: 's2',
        state: 'running',
        agentStatus: { state: 'working', app: 'claude' },
      },
      { id: 't3', runtimeSessionId: 's9', state: 'running', agentStatus: { state: 'working' } },
    ]
    expect(homeRunningRows([claudeRun], catalog, NOW, terminals)).toEqual([
      {
        id: 's1',
        title: 'Usage store refactor',
        detail: 'adea · feat/usage-store',
        status: 'Working',
        tone: 'accent',
        live: true,
        meta: '12m',
      },
      {
        id: 's2',
        title: 'Sidebar overflow fix',
        detail: 'adea · fix/sidebar',
        status: 'Working',
        tone: 'accent',
        live: true,
      },
    ])
    expect(homeAttentionItems([claudeRun], catalog, terminals)).toEqual([])
    expect(homeRunningRows([claudeRun], catalog, NOW)).toEqual([])
  })

  test('an untitled session is named after its harness, never the agent profile id', () => {
    const untitled = {
      ...catalog,
      sessions: [{ id: 's3', projectId: 'p1', worktreeId: 'w3' }] as unknown as RuntimeSession[],
      worktrees: [{ id: 'w3', headRef: 'main' }] as unknown as Worktree[],
    }
    const piRun = {
      ...run('s3', 'working'),
      agentProfile: { id: 'prf_01K8Z0CTYEAD', displayName: 'Pi' },
    } as unknown as HarnessRun
    expect(homeRunningRows([piRun], untitled, NOW)[0]).toMatchObject({
      title: 'Pi session',
      detail: 'adea · main',
    })
    // A run recorded before the host named its harness carries the profile id as its name.
    const legacy = {
      ...piRun,
      state: 'awaiting_input',
      agentProfile: { id: 'prf_01K8Z0CTYEAD', displayName: 'prf_01K8Z0CTYEAD' },
    } as unknown as HarnessRun
    expect(homeRunningRows([{ ...legacy, state: 'working' }], untitled, NOW)[0]?.title).toBe(
      'Session'
    )
    expect(homeAttentionItems([legacy], untitled)[0]).toMatchObject({
      who: 'Agent',
      title: 'Agent is waiting for your reply',
      detail: 'Session · adea · main',
    })
    expect(homeAttentionItems([{ ...piRun, state: 'awaiting_input' }], untitled)[0]).toMatchObject({
      who: 'Pi',
      title: 'Pi is waiting for your reply',
      detail: 'Pi session · adea · main',
    })
  })

  test('only the latest run per session counts, and finished ones are recent', () => {
    const runs = [
      run('s2', 'working', '2026-11-13T10:00:00Z'),
      run('s2', 'completed', '2026-11-13T11:00:00Z', '2026-11-13T11:30:00Z'),
    ]
    expect(homeRunningRows(runs, catalog, NOW)).toEqual([])
    expect(homeRecentRows(runs, catalog)).toEqual([
      expect.objectContaining({
        id: 's2',
        title: 'Sidebar overflow fix',
        detail: 'adea · fix/sidebar',
        tone: 'success',
      }),
    ])
  })

  test('an untouched session waiting for its first message is not Needs you', () => {
    const fresh = {
      ...catalog,
      sessions: [{ ...catalog.sessions[0]!, hasActivity: false }] as unknown as RuntimeSession[],
    }
    expect(homeAttentionItems([run('s1', 'awaiting_input')], fresh)).toEqual([])
    expect(homeAttentionItems([run('s1', 'awaiting_approval')], fresh)).toHaveLength(1)
  })

  test('a terminal program blocked on the person (OSC 7501) is Needs you for its session', () => {
    const terminals = [
      {
        id: 't1',
        runtimeSessionId: 's2',
        state: 'running',
        agentStatus: { state: 'blocked', kind: 'permission' },
      },
      // Exited, or not blocked: nothing.
      { id: 't2', runtimeSessionId: 's1', state: 'exited', agentStatus: { state: 'blocked' } },
      { id: 't3', runtimeSessionId: 's1', state: 'running', agentStatus: { state: 'working' } },
    ]
    expect(homeAttentionItems([], catalog, terminals)).toEqual([
      {
        id: 'session:s2',
        who: 'Terminal',
        title: 'Terminal is waiting for your approval',
        detail: 'Sidebar overflow fix · adea · fix/sidebar',
        need: 'Approval',
        runtimeSessionId: 's2',
        projectId: 'p1',
        terminalId: 't1',
      },
    ])
    // A run that already says the session waits is the one item for it.
    expect(
      homeAttentionItems([run('s2', 'awaiting_approval')], catalog, terminals).map(
        (item) => item.who
      )
    ).toEqual(['Claude Code'])
  })

  test('Needs you says what the agent asked for, in its own words when it gave them', () => {
    const terminals = [
      {
        id: 't1',
        runtimeSessionId: 's2',
        state: 'running',
        agentStatus: {
          state: 'blocked',
          kind: 'permission',
          app: 'claude',
          message: '  Claude needs your\n permission to merge !81 ',
        },
      },
    ]
    expect(homeAttentionItems([], catalog, terminals)).toEqual([
      expect.objectContaining({
        who: 'Claude Code',
        title: 'Claude needs your permission to merge !81',
        detail: 'Sidebar overflow fix · adea · fix/sidebar',
      }),
    ])
    // A run bound to that terminal takes the terminal's words too.
    const bound = { ...run('s2', 'awaiting_approval'), terminalId: 't1' } as HarnessRun
    expect(homeAttentionItems([bound], catalog, terminals)).toEqual([
      expect.objectContaining({
        who: 'Claude Code',
        title: 'Claude needs your permission to merge !81',
      }),
    ])
  })

  test('a terminal agent that gave no name is named after what its pane showed', () => {
    reportTerminalAgent('t9', { id: 'claude-code', name: 'Claude Code' }, 's2')
    const terminals = [
      {
        id: 't9',
        runtimeSessionId: 's2',
        state: 'running',
        agentStatus: { state: 'blocked', kind: 'permission', message: 'approve Bash: git merge' },
      },
    ]
    expect(homeAttentionItems([], catalog, terminals)).toEqual([
      expect.objectContaining({ who: 'Claude Code', title: 'Claude Code wants to run git merge' }),
    ])
    reportTerminalAgent('t9', undefined)
  })

  test('Needs you names the harness that waits, so its logo can stand for it', () => {
    const piRun = {
      ...run('s1', 'awaiting_input'),
      installationId: 'inst-pi',
      agentProfile: { id: 'prf_1', displayName: 'My Pi' },
    } as unknown as HarnessRun
    // The installation's family, from the harness inventory.
    const families = new Map([['inst-pi', 'pi']])
    expect(
      homeAttentionItems([piRun], { ...catalog, harnessFamily: (id) => families.get(id) })[0]
    ).toMatchObject({ who: 'My Pi', harnessId: 'pi' })
    // Without the inventory: the harness its name stands for, or none when it names none.
    expect(homeAttentionItems([run('s1', 'awaiting_input')], catalog)[0]?.harnessId).toBe(
      'claude-code'
    )
    expect(homeAttentionItems([piRun], catalog)[0]?.harnessId).toBeUndefined()
    // A terminal program blocked on the person: the agent it runs.
    const terminals = [
      {
        id: 't1',
        runtimeSessionId: 's2',
        state: 'running',
        agentStatus: { state: 'blocked', kind: 'permission', app: 'codex' },
      },
      {
        id: 't2',
        runtimeSessionId: 's1',
        state: 'running',
        agentStatus: { state: 'blocked', kind: 'permission' },
      },
    ]
    expect(
      homeAttentionItems([], catalog, terminals).map((item) => [item.who, item.harnessId])
    ).toEqual([
      ['Codex', 'codex'],
      ['Terminal', undefined],
    ])
  })

  test('approval headlines read as a sentence', () => {
    expect(homeApprovalHeadline('Codex', 'Edit src/app.ts')).toBe('Codex wants to edit src/app.ts')
    expect(homeApprovalHeadline('Pi', 'Merge !81 into main?')).toBe('Pi: Merge !81 into main?')
    expect(homeApprovalHeadline('Pi', '   ')).toBe('Pi is waiting for your approval')
    expect(homeNeedHeadline('Codex', 'Reply')).toBe('Codex is waiting for your reply')
    expect(homeNeedHeadline('Antigravity', 'Sign-in')).toBe('Antigravity needs you to sign in')
    expect(homeNeedHeadline('Pi', undefined)).toBe('Pi is waiting for you')
    expect(homeNeedHeadline('Claude Code', 'Approval', 'approve Edit: src/cart.ts')).toBe(
      'Claude Code wants to edit src/cart.ts'
    )
    expect(homeNeedHeadline('Claude Code', 'Approval', 'approve mcp__gitlab: list MRs')).toBe(
      'Claude Code wants to use mcp__gitlab: list MRs'
    )
    expect(homeNeedHeadline('Pi', 'Reply', 'Which branch should I use?')).toBe(
      'Which branch should I use?'
    )
  })

  test('sessions waiting on the user become Needs you items that open the session', () => {
    expect(homeAttentionItems([run('s1', 'awaiting_approval')], catalog)).toEqual([
      expect.objectContaining({
        id: 'session:s1',
        who: 'Claude Code',
        title: 'Claude Code is waiting for your approval',
        detail: 'Usage store refactor · adea · feat/usage-store',
        runtimeSessionId: 's1',
        projectId: 'p1',
      }),
    ])
  })

  test('each permission request a structured harness waits on is its own answerable item', () => {
    const asking = {
      ...run('s1', 'awaiting_approval'),
      pendingApprovals: [
        {
          requestId: 'acp:c:1:permission:n:4',
          requestEventId: 'event-4',
          generation: 2,
          prompt: 'Run npm test',
          effectDigest: `sha256:${'c'.repeat(64)}`,
          requestedAt: '2026-11-13T11:58:00Z',
        },
      ],
    } as HarnessRun
    expect(homeAttentionItems([asking], catalog)).toEqual([
      {
        id: 'harness-approval:run-s1-awaiting_approval:acp:c:1:permission:n:4',
        who: 'Claude Code',
        title: 'Claude Code wants to run npm test',
        detail: 'Usage store refactor · adea · feat/usage-store',
        need: 'Approval',
        since: '2026-11-13T11:58:00Z',
        runtimeSessionId: 's1',
        projectId: 'p1',
        harnessId: 'claude-code',
        approval: {
          harnessRunId: 'run-s1-awaiting_approval',
          generation: 2,
          requestId: 'acp:c:1:permission:n:4',
          effectDigest: `sha256:${'c'.repeat(64)}`,
        },
      },
    ])
    // Still listed while the harness streams meanwhile and the run reads working.
    expect(homeAttentionItems([{ ...asking, state: 'working' }], catalog)).toHaveLength(1)
    // Answered or expired, it is gone: the session is then an ordinary waiting one, if at all.
    expect(
      homeAttentionItems([{ ...asking, state: 'working', pendingApprovals: undefined }], catalog)
    ).toEqual([])
  })

  test('a Needs you answer goes to the host as the request it names', async () => {
    const commands: Array<{ operation: string; body: unknown; resource: unknown }> = []
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    const runtime = {
      preferenceScope: () => scope,
      execute: async (command: { operation: string; body: unknown; resource?: unknown }) => {
        commands.push({
          operation: command.operation,
          body: command.body,
          resource: command.resource,
        })
        return { ok: true, value: {} }
      },
    } as unknown as Parameters<typeof answerHomeHarnessApproval>[0]
    const item = {
      id: 'harness-approval:run-1:req-1',
      who: 'Claude Code',
      title: 'Run npm test',
      runtimeSessionId: 's1',
      approval: {
        harnessRunId: 'run-1',
        generation: 2,
        requestId: 'req-1',
        effectDigest: `sha256:${'c'.repeat(64)}`,
      },
    }
    await answerHomeHarnessApproval(runtime, item, 'approved')
    expect(commands).toEqual([
      {
        operation: 'dev.session.answerHarnessApproval',
        body: {
          runtimeSessionId: 's1',
          expectedGeneration: 2,
          harnessRunId: 'run-1',
          approvalRequestId: 'req-1',
          effectDigest: `sha256:${'c'.repeat(64)}`,
          decision: 'approved',
        },
        resource: { kind: 'runtime_session', id: 's1', generation: 2 },
      },
    ])
    await expect(
      answerHomeHarnessApproval(runtime, { ...item, approval: undefined }, 'denied')
    ).rejects.toThrow('This approval cannot be answered here.')
  })
})

const pr = (overrides: Partial<GitHubPullRequestSummary>) =>
  ({
    id: 'gl:adea/adea!228',
    number: 228,
    title: 'Home view',
    url: 'https://gitlab.com/adea/adea/-/merge_requests/228',
    state: 'open',
    draft: false,
    author: { login: 'andrewmf' },
    requestedReviewers: [],
    reviews: [],
    checks: { state: 'success', passing: 3, failing: 0, running: 0, skipped: 0, total: 3 },
    updatedAt: '2026-11-13T11:00:00Z',
    ...overrides,
  }) as unknown as GitHubPullRequestSummary

describe('pull requests', () => {
  const viewers = new Map([['gitlab', 'andrewmf'] as const])

  test('authored and review-requested open pull requests, requests first, with checks', () => {
    const rows = homePullRequestRows(
      [
        pr({}),
        pr({
          id: 'gl:adea/ui!12',
          number: 12,
          title: 'Tokens',
          author: { login: 'someone' } as never,
          requestedReviewers: [{ kind: 'user', login: 'AndrewMF' }] as never,
          checks: { state: 'pending', passing: 1, failing: 0, running: 2, skipped: 0, total: 3 },
        }),
        pr({ id: 'gl:adea/x!3', number: 3, author: { login: 'other' } as never }),
      ],
      viewers
    )
    expect(rows).toEqual([
      {
        id: 'gl:adea/ui!12',
        title: 'Tokens',
        reference: '!12',
        status: 'Review requested · 2 running',
        tone: 'warning',
        review: true,
      },
      {
        id: 'gl:adea/adea!228',
        title: 'Home view',
        reference: '!228',
        status: 'Checks passed',
        tone: 'success',
      },
    ])
  })

  test('failing checks and drafts read plainly; no viewer, no rows', () => {
    expect(homePullRequestRows([pr({ draft: true })], viewers)[0]!.status).toBe('Draft')
    expect(
      homePullRequestRows(
        [
          pr({
            checks: { state: 'failure', passing: 1, failing: 1, running: 0, skipped: 0, total: 2 },
          }),
        ],
        viewers
      )[0]!.status
    ).toBe('Checks failing')
    expect(homePullRequestRows([pr({})], new Map())).toEqual([])
  })
})

describe('project names', () => {
  test('a project is named after its first repository folder', () => {
    const names = homeProjectNames(
      [
        { id: 'p1', repoIds: ['r1'] },
        { id: 'p2', repoIds: ['missing', 'r2'] },
        { id: 'p3', repoIds: [] },
      ],
      [
        { id: 'r1', canonicalRoot: '/Users/amf/Developer/Adea/adea' },
        { id: 'r2', canonicalRoot: 'C:\\code\\ui\\' },
      ]
    )
    expect([...names]).toEqual([
      ['p1', 'adea'],
      ['p2', 'ui'],
    ])
  })
})

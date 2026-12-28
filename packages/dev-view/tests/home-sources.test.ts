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
  readHomeDevSources,
} from '../src/home-sources'
import {
  markNeedsYouSeen,
  needsYouSeen,
  openNeedsYouReporter,
  reportNeedsYou,
  resetNeedsYou,
} from '../src/layout/needs-you'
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

/** Session s1's own agent, and a newer one launched alongside it in another terminal. */
const own = (state: HarnessRun['state']) => run('s1', state, '2026-11-13T11:00:00Z')
const beside = (state: HarnessRun['state'], finishedAt?: string) =>
  ({
    ...run('s1', state, '2026-11-13T11:30:00Z', finishedAt),
    id: 'run-beside',
    terminalId: 't2',
    alongside: true,
  }) as unknown as HarnessRun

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

  test('an agent started from a pane counts as running after the session’s own run ended', () => {
    const terminals = [
      {
        id: 't2',
        runtimeSessionId: 's1',
        state: 'running',
        agentStatus: { state: 'working', app: 'claude' },
      },
    ]
    for (const state of ['completed', 'awaiting_input'] as const)
      expect(
        homeRunningRows([run('s1', state)], catalog, NOW, terminals).map((row) => row.id)
      ).toEqual(['s1'])
    // It is one or the other, never also among the finished ones.
    const ended = [run('s1', 'completed', undefined, '2026-11-13T11:50:00Z')]
    expect(homeRecentRows(ended, catalog, NOW)).toHaveLength(1)
    expect(homeRecentRows(ended, catalog, NOW, terminals)).toEqual([])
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

  test('a second agent alongside never hides what the session’s own agent does', () => {
    // Its own agent waits for an approval while the newer one beside it works: both show.
    expect(
      homeAttentionItems([beside('working'), own('awaiting_approval')], catalog).map(
        (item) => item.need
      )
    ).toEqual(['Approval'])
    expect(
      homeRunningRows([beside('working'), own('awaiting_approval')], catalog, NOW).map(
        (row) => row.id
      )
    ).toEqual(['s1'])
    // Both wait: one item for the session, and the approval is the one it names.
    expect(
      homeAttentionItems([beside('awaiting_input'), own('awaiting_approval')], catalog).map(
        (item) => [item.id, item.need]
      )
    ).toEqual([['session:s1', 'Approval']])
    // The one beside it is done: the session still works, so it is not a finished one.
    const done = [beside('completed', '2026-11-13T11:40:00Z'), own('working')]
    expect(homeRunningRows(done, catalog, NOW).map((row) => [row.id, row.meta])).toEqual([
      ['s1', '1h'],
    ])
    expect(homeRecentRows(done, catalog)).toEqual([])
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
        // Only chat can answer what the host holds for a run without a terminal.
        chat: true,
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
    // A question is asked in its own words and opens its session; there is nothing to approve.
    const [question] = homeAttentionItems(
      [
        {
          ...asking,
          pendingApprovals: undefined,
          pendingQuestion: { prompt: 'Which\ntarget?', requestedAt: '2026-12-25T10:00:00.000Z' },
        },
      ],
      catalog
    )
    expect(question).toMatchObject({
      need: 'Reply',
      title: expect.stringMatching(/ asks: Which target\?$/),
      chat: true,
    })
    expect(question).not.toHaveProperty('approval')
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
    // A refusal keeps its code: it says whether the request still waits.
    const refusing = {
      ...runtime,
      execute: async () => ({
        ok: false,
        error: { code: 'already_completed', message: 'expired', retryable: false },
      }),
    } as unknown as typeof runtime
    await expect(answerHomeHarnessApproval(refusing, item, 'denied')).rejects.toMatchObject({
      code: 'already_completed',
      message: 'expired',
    })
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
  /** Reviewed where no review is required: the provider gives no decision, only the reviews. */
  const reviewed = (state: string) =>
    homePullRequestRows(
      [pr({ reviews: [{ actor: { login: 'dana' }, state }] as never })],
      viewers
    )[0]

  test('authored and review-requested open pull requests, requests first, with checks', () => {
    const rows = homePullRequestRows(
      [
        pr({}),
        pr({
          id: 'gl:adea/ui!12',
          number: 12,
          title: 'Tokens',
          url: 'https://gitlab.com/adea/ui/-/merge_requests/12',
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
        status: 'Review requested · Checks running',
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

  test('a review that decides nothing for the repository still reads as in Source control', () => {
    expect(reviewed('changes_requested')).toMatchObject({
      status: 'Changes requested',
      tone: 'warning',
    })
    expect(reviewed('approved')).toMatchObject({ status: 'Approved', tone: 'success' })
    expect(reviewed('commented')).toMatchObject({ status: 'Checks passed', tone: 'success' })
  })

  test('a repository checked out twice lists each of its pull requests once', () => {
    const rows = homePullRequestRows([pr({ repoId: 'r1' }), pr({ repoId: 'r2' })], viewers)
    expect(rows.map((row) => row.id)).toEqual(['gl:adea/adea!228'])
  })

  test('a checkout from before the repository was renamed does not list them again', () => {
    const rows = homePullRequestRows([pr({ id: 'gl:adea/old!228' }), pr({})], viewers)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.detail).toBeUndefined()
  })

  test('the same number in two repositories names the repository', () => {
    const rows = homePullRequestRows(
      [
        pr({}),
        pr({ id: 'gl:adea/ui!228', url: 'https://gitlab.com/adea/ui/-/merge_requests/228' }),
        pr({
          id: 'gl:adea/ui!229',
          number: 229,
          url: 'https://gitlab.com/adea/ui/-/merge_requests/229',
        }),
      ],
      viewers
    )
    expect(rows.map((row) => row.detail)).toEqual(['adea', 'ui', undefined])
    // A fork has the repository's own name: whose it is tells them apart.
    const fork = pr({
      id: 'gl:me/adea!228',
      url: 'https://gitlab.com/me/adea/-/merge_requests/228',
    })
    expect(homePullRequestRows([pr({}), fork], viewers).map((row) => row.detail)).toEqual([
      'adea/adea',
      'me/adea',
    ])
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

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }
const failed = (code: string): Reply => ({ ok: false, error: { code, message: code } })
const items = (list: readonly unknown[]): Reply => ({ ok: true, value: { items: list } })

/** A runtime that answers each operation from `replies`, and an empty list to any other. */
const fakeRuntime = (
  replies: Record<string, (body: Record<string, unknown>) => Reply>
): Parameters<typeof readHomeDevSources>[0] =>
  ({
    preferenceScope: () => SCOPE,
    state: () => ({ status: 'ready' }),
    execute: async (command: { operation: string; body: Record<string, unknown> }) =>
      replies[command.operation]?.(command.body) ?? items([]),
  }) as unknown as Parameters<typeof readHomeDevSources>[0]

const forgeRepos = [
  { id: 'r-gl', canonicalRoot: '/a', remote: { provider: 'gitlab' } },
  { id: 'r-gh', canonicalRoot: '/b', remote: { provider: 'github' } },
]
const mine = (id: string) =>
  pr({ id, number: Number(/\d+$/.exec(id)![0]), url: id, author: { login: 'andrewmf' } as never })
const rowIds = (snapshot: Awaited<ReturnType<typeof readHomeDevSources>>) =>
  snapshot.pullRequests?.state === 'connected'
    ? snapshot.pullRequests.rows.map((row) => row.id)
    : snapshot.pullRequests?.state

describe('reading the sources', () => {
  test('the runs of an archived session are left out, unless the sessions could not be read', async () => {
    const runs = [
      run('s1', 'completed', undefined, '2026-11-13T11:50:00Z'),
      run('archived', 'cancelled', undefined, '2026-11-13T11:55:00Z'),
    ]
    const read = (sessions: Reply) =>
      readHomeDevSources(
        fakeRuntime({
          'dev.harness.runs': () => items(runs),
          'dev.session.list': () => sessions,
        }),
        { now: NOW }
      )
    expect((await read(items(catalog.sessions))).recent?.map((row) => row.id)).toEqual(['s1'])
    expect((await read(failed('not_ready'))).recent?.map((row) => row.id)).toEqual([
      'archived',
      's1',
    ])
  })

  // Without either list a removed session's wait, or a working agent's, would count as waiting.
  test('what waits is unread when the sessions or the terminals could not be read', async () => {
    const read = async (sessions: Reply, terminals: Reply) => {
      const { attention } = await readHomeDevSources(
        fakeRuntime({
          'dev.harness.runs': () =>
            items([
              { ...run('s1', 'awaiting_input'), terminalId: 't1' },
              run('archived', 'awaiting_input'),
            ]),
          'dev.session.list': () => sessions,
          'dev.terminal.list': () => terminals,
        }),
        { now: NOW, attentionOnly: true }
      )
      return attention?.map((item) => item.runtimeSessionId)
    }
    const sessions = items(catalog.sessions)
    const working = items([
      { id: 't1', runtimeSessionId: 's1', state: 'running', agentStatus: { state: 'working' } },
    ])
    expect(await read(sessions, working)).toEqual([])
    expect(await read(failed('not_ready'), working)).toBeUndefined()
    expect(await read(sessions, failed('not_ready'))).toBeUndefined()
  })

  test('sessions that could not be read are said to have failed; a host without them has none', async () => {
    const read = await readHomeDevSources(
      fakeRuntime({ 'dev.harness.runs': () => failed('not_ready') }),
      { now: NOW }
    )
    expect(read.sessionsFailed).toBe(true)
    expect(read.running).toBeUndefined()
    // An agent may be working in a terminal, so without them nothing found is not nothing running.
    const partly = await readHomeDevSources(
      fakeRuntime({ 'dev.terminal.list': () => failed('not_ready') }),
      { now: NOW }
    )
    expect(partly.sessionsFailed).toBe(true)
    expect(partly.running).toBeUndefined()
    expect(partly.attention).toBeUndefined()
    const working = await readHomeDevSources(
      fakeRuntime({
        'dev.harness.runs': () => items([run('s1', 'working')]),
        'dev.session.list': () => items(catalog.sessions),
        'dev.terminal.list': () => failed('not_ready'),
      }),
      { now: NOW }
    )
    expect(working.running?.map((row) => row.id)).toEqual(['s1'])
    expect((await readHomeDevSources(fakeRuntime({}), { now: NOW })).sessionsFailed).toBeUndefined()
    const none = { ...fakeRuntime({}), state: () => ({ status: 'unavailable' }) } as never
    expect((await readHomeDevSources(none, { now: NOW })).sessionsFailed).toBeUndefined()
  })

  test('a host that runs no sessions or no terminals has none, not unread ones', async () => {
    const none = failed('capability_unavailable')
    // A desktop app that only controls other machines.
    const clientOnly = await readHomeDevSources(
      fakeRuntime({
        'dev.harness.runs': () => none,
        'dev.session.list': () => none,
        'dev.terminal.list': () => none,
        'dev.repo.list': () => none,
      }),
      { now: NOW }
    )
    expect(clientOnly.sessionsFailed).toBeUndefined()
    expect(clientOnly).toMatchObject({ running: [], recent: [], attention: [] })
    expect(clientOnly.pullRequests).toBeUndefined()
    const { attention } = await readHomeDevSources(
      fakeRuntime({
        'dev.harness.runs': () => items([run('s1', 'awaiting_approval')]),
        'dev.session.list': () => items(catalog.sessions),
        'dev.terminal.list': () => none,
      }),
      { now: NOW }
    )
    expect(attention?.map((item) => item.runtimeSessionId)).toEqual(['s1'])
  })

  // Dev view's sidebar reports the waits, and it is unmounted while another view is open.
  test('a session that waits again after Dev view closed counts as unseen', async () => {
    resetNeedsYou()
    let state: HarnessRun['state'] = 'awaiting_input'
    const runtime = fakeRuntime({
      'dev.harness.runs': () => items([run('s1', state)]),
      'dev.session.list': () => items(catalog.sessions),
    })
    const read = async () => {
      const { attention } = await readHomeDevSources(runtime, { now: NOW, attentionOnly: true })
      return attention?.map((item) => item.runtimeSessionId)
    }
    const close = openNeedsYouReporter()
    reportNeedsYou(['s1', 'on-a-machine'])
    markNeedsYouSeen('s1')
    markNeedsYouSeen('on-a-machine')
    close()
    expect(await read()).toEqual(['s1'])
    expect(needsYouSeen('s1')).toBe(true)
    state = 'working'
    expect(await read()).toEqual([])
    state = 'awaiting_input'
    expect(await read()).toEqual(['s1'])
    expect(needsYouSeen('s1')).toBe(false)
    // A session this device does not list says nothing about its wait.
    expect(needsYouSeen('on-a-machine')).toBe(true)

    // With Dev view open its sidebar is the newer word, whatever Home reads.
    const closeAgain = openNeedsYouReporter()
    reportNeedsYou(['s1'])
    markNeedsYouSeen('s1')
    state = 'working'
    await read()
    expect(needsYouSeen('s1')).toBe(true)
    closeAgain()
    resetNeedsYou()
  })

  test('a forge that has never answered is unread, neither signed out nor without pull requests', async () => {
    let account: Reply = failed('remote_unavailable')
    let summaries: Reply = failed('rate_limited')
    let repos: Reply = items(forgeRepos.slice(0, 1))
    const runtime = fakeRuntime({
      'dev.repo.list': () => repos,
      'dev.gitlab.account': () => account,
      'dev.gitlab.pullRequestSummaries': () => summaries,
    })
    const read = async () => rowIds(await readHomeDevSources(runtime, { now: NOW }))
    expect(await read()).toBe('unread')
    account = { ok: true, value: { login: 'andrewmf' } }
    expect(await read()).toBe('unread')
    // A repository the person may not read has none for them.
    summaries = failed('not_found')
    expect(await read()).toEqual([])
    summaries = items([mine('gl:a/a!1')])
    expect(await read()).toEqual(['gl:a/a!1'])
    repos = failed('not_ready')
    expect(await read()).toBe('unread')
    account = failed('unauthenticated')
    repos = items(forgeRepos.slice(0, 1))
    expect(await read()).toBe('disconnected')
  })

  test('a merged pull request leaves although another forge never answered', async () => {
    let open = [mine('gh:b/b#2')]
    const runtime = fakeRuntime({
      'dev.repo.list': () => items(forgeRepos),
      'dev.gitlab.account': () => failed('remote_unavailable'),
      'dev.github.account': () => ({ ok: true, value: { login: 'andrewmf' } }),
      'dev.github.pullRequestSummaries': () => items(open),
    })
    expect(rowIds(await readHomeDevSources(runtime, { now: NOW }))).toEqual(['gh:b/b#2'])
    open = []
    // Not "none open", and no reason to keep the ones shown.
    expect((await readHomeDevSources(runtime, { now: NOW })).pullRequests).toEqual({
      state: 'unread',
      othersRead: true,
    })
  })

  test('pull requests past the first page are found', async () => {
    const runtime = fakeRuntime({
      'dev.repo.list': () => items(forgeRepos.slice(0, 1)),
      'dev.gitlab.account': () => ({ ok: true, value: { login: 'andrewmf' } }),
      'dev.gitlab.pullRequestSummaries': (body) =>
        body.cursor === 'next'
          ? items([mine('gl:a/a!1')])
          : { ok: true, value: { items: [], nextCursor: 'next' } },
    })
    expect(rowIds(await readHomeDevSources(runtime, { now: NOW }))).toEqual(['gl:a/a!1'])
  })

  test('a forge that stops answering keeps its last pull requests; a sign-out drops them', async () => {
    let account: Reply | undefined
    let summaries: Reply | undefined
    const runtime = fakeRuntime({
      'dev.repo.list': () => items(forgeRepos),
      'dev.gitlab.account': () => account ?? { ok: true, value: { login: 'andrewmf' } },
      'dev.github.account': () => ({ ok: true, value: { login: 'andrewmf' } }),
      'dev.gitlab.pullRequestSummaries': () => summaries ?? items([mine('gl:a/a!1')]),
      'dev.github.pullRequestSummaries': () => items([mine('gh:b/b#2')]),
    })
    const read = async () => rowIds(await readHomeDevSources(runtime, { now: NOW }))
    const both = ['gl:a/a!1', 'gh:b/b#2']
    expect(await read()).toEqual(both)
    summaries = failed('rate_limited')
    expect(await read()).toEqual(both)
    account = failed('remote_unavailable')
    expect(await read()).toEqual(both)
    summaries = failed('not_found')
    expect(await read()).toEqual(['gh:b/b#2'])
    summaries = undefined
    expect(await read()).toEqual(both)
    account = failed('unauthenticated')
    expect(await read()).toEqual(['gh:b/b#2'])
  })
})

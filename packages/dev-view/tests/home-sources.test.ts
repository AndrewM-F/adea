import { describe, expect, test } from 'bun:test'
import type {
  GitHubPullRequestSummary,
  HarnessRun,
  RuntimeSession,
  UsageAppState,
  UsageBlock,
  Worktree,
} from '@adea-ai/types/dev-runtime'
import {
  homeAttentionItems,
  homeProjectNames,
  homePullRequestRows,
  homeRecentRows,
  homeRunningRows,
  homeUsageRows,
} from '../src/home-sources'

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

  test('sessions waiting on the user become Needs you items that open the session', () => {
    expect(homeAttentionItems([run('s1', 'awaiting_approval')], catalog)).toEqual([
      expect.objectContaining({
        id: 'session:s1',
        who: 'Claude Code',
        title: 'Usage store refactor',
        runtimeSessionId: 's1',
        projectId: 'p1',
      }),
    ])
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

const block = (endTime: string, active = true) =>
  ({ id: 'b', startTime: '', endTime, active, gap: false }) as unknown as UsageBlock

describe('usage', () => {
  const ready = {
    enabled: true,
    engine: { name: 'ccusage', version: '17', state: 'ready' },
    sources: [],
  } as UsageAppState

  test('the active 5-hour window shows the share left and when it resets', () => {
    expect(homeUsageRows(ready, [block('2026-11-13T13:30:00Z')], NOW)).toEqual([
      {
        id: 'claude-5h',
        label: 'Claude Code · 5-hour',
        percentLeft: 30,
        resets: 'resets in 1 h 30 min',
      },
    ])
  })

  test('no active window means a fresh one', () => {
    expect(homeUsageRows(ready, [block('2026-11-13T09:00:00Z', false)], NOW)![0]!.percentLeft).toBe(
      100
    )
  })

  test('off, missing ccusage or no report draw the Set up state', () => {
    expect(homeUsageRows({ ...ready, enabled: false }, [], NOW)).toBeUndefined()
    expect(
      homeUsageRows({ ...ready, engine: { ...ready.engine, state: 'missing' } }, [], NOW)
    ).toBeUndefined()
    expect(homeUsageRows(ready, undefined, NOW)).toBeUndefined()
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

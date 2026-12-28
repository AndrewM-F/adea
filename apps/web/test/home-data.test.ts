import { describe, expect, test } from 'bun:test'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { readFileSync } from 'node:fs'
import type { TaskSummary } from '@adea-ai/types'
import type { HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'
import type { CortanaProposalView } from '@adea-ai/workspace-ui/cortana-add-on'
import type { RelayApprovalRequest, UsageLimitAccount } from '@adea-ai/workspace-ui/platform'
import {
  homeAnswer,
  stampNeedsYou,
  homeApprovalOpen,
  homeData,
  homeRowOpen,
  limitUsage,
  memoryProposalItems,
  mergeHomeDev,
  openTaskRows,
  readHomeDev,
  relayApprovalItems,
  spendCapUsage,
} from '../src/lib/home-data'

const relay = {
  requestId: 'r1',
  kind: 'device',
  memberName: 'Studio Mac',
  isSelf: true,
  access: 'commands',
  label: 'Studio Mac wants to join',
  sessionFingerprint: 'S',
  deviceFingerprint: 'D',
  requestedAt: '2026-11-13T10:00:00Z',
} as unknown as RelayApprovalRequest

const memory = (state: string) =>
  ({
    record: {
      proposal: { proposal_id: 'm1', title: 'Release host' },
      state: { state },
      updated_at: '2026-11-13T10:00:00Z',
    },
  }) as unknown as CortanaProposalView

const task = (id: string, lifecycleState: TaskSummary['lifecycleState'], updatedAt: string) =>
  ({
    conversation: {},
    id,
    lifecycleState,
    priority: 'normal',
    title: `Task ${id}`,
    updatedAt,
  }) as unknown as TaskSummary

const dev: HomeDevSnapshot = {
  running: [{ id: 's1', title: 'Usage store refactor', status: 'Working' }],
  attention: [
    { id: 'session:s2', who: 'Claude Code', title: 'Fix', runtimeSessionId: 's2', projectId: 'p1' },
  ],
  pullRequests: { state: 'disconnected', provider: 'gitlab' },
  targets: new Map([
    ['s1', { kind: 'session', runtimeSessionId: 's1', projectId: 'p1' }],
    ['s2', { kind: 'session', runtimeSessionId: 's2', projectId: 'p1' }],
    ['gl:a!1', { kind: 'url', url: 'https://gitlab.com/a/-/merge_requests/1' }],
  ]),
}

describe('Needs you', () => {
  test('session requests answer with Approve or Deny', () => {
    expect(relayApprovalItems([{ ...relay, kind: 'session' }])).toEqual([
      {
        id: 'relay:r1',
        who: 'You',
        title: 'Studio Mac wants to join',
        need: 'Approval',
        since: '2026-11-13T10:00:00Z',
        detail: 'Wants to run commands',
        choices: [
          { id: 'approve', label: 'Approve', primary: true },
          { id: 'deny', label: 'Deny' },
        ],
      },
    ])
    expect(
      relayApprovalItems([{ ...relay, kind: 'session', isSelf: false, memberName: 'Dana' }])[0]?.who
    ).toBe('Dana')
    expect(homeAnswer('relay:r1', 'approve')).toEqual({
      kind: 'relay',
      requestId: 'r1',
      approve: true,
    })
    expect(homeAnswer('relay:r1', 'deny')).toMatchObject({ approve: false })
  })

  test('machine enrollment is not approved from Home without comparing its code', () => {
    expect(relayApprovalItems([relay])).toEqual([
      expect.objectContaining({
        id: 'machine:r1',
        choices: [],
        detail: 'Compare the code in Machines settings',
      }),
    ])
    expect(homeData({ relay: [relay] }).approvals).toHaveLength(1)
    expect(homeAnswer('machine:r1', 'approve')).toBeUndefined()
    expect(homeApprovalOpen('machine:r1', dev)).toEqual({ kind: 'machines' })
  })

  test('only pending memories show, answered with Save or Reject', () => {
    expect(memoryProposalItems([memory('pending_approval'), memory('applied')])).toHaveLength(1)
    expect(homeAnswer('memory:m1', 'rejected')).toEqual({
      kind: 'memory',
      proposalId: 'm1',
      decision: 'rejected',
    })
  })

  test('waiting sessions have no inline answer and open their session', () => {
    const approvals = homeData({ dev }).approvals!
    expect(approvals).toEqual([expect.objectContaining({ id: 'session:s2', choices: [] })])
    expect(homeAnswer('session:s2', 'anything')).toBeUndefined()
    expect(homeApprovalOpen('session:s2', dev)).toEqual({
      kind: 'session',
      runtimeSessionId: 's2',
      projectId: 'p1',
    })
    expect(homeApprovalOpen('relay:r1', dev)).toEqual({ kind: 'tasks' })
  })

  test('a harness permission request is answered in place with Approve or Deny', () => {
    const asking = {
      id: 'harness-approval:run-1:req-1',
      who: 'Claude Code',
      title: 'Run npm test',
      detail: 'Usage store refactor · adea',
      need: 'Approval',
      since: '2026-11-13T11:58:00Z',
      runtimeSessionId: 's1',
      projectId: 'p1',
      harnessId: 'claude-code',
      approval: {
        harnessRunId: 'run-1',
        generation: 2,
        requestId: 'req-1',
        effectDigest: `sha256:${'c'.repeat(64)}`,
      },
    }
    const harnessDev: HomeDevSnapshot = { targets: new Map(), attention: [asking] }
    expect(homeData({ dev: harnessDev }).approvals).toEqual([
      {
        id: asking.id,
        who: 'Claude Code',
        title: 'Run npm test',
        detail: 'Usage store refactor · adea',
        need: 'Approval',
        since: '2026-11-13T11:58:00Z',
        harnessId: 'claude-code',
        choices: [
          { id: 'approve', label: 'Approve', primary: true },
          { id: 'deny', label: 'Deny' },
        ],
      },
    ])
    expect(homeAnswer(asking.id, 'approve', [], harnessDev)).toEqual({
      kind: 'harness',
      item: asking,
      decision: 'approved',
    })
    expect(homeAnswer(asking.id, 'deny', [], harnessDev)).toMatchObject({ decision: 'denied' })
    // Gone from the snapshot (answered or expired), or another choice: nothing to send.
    expect(homeAnswer(asking.id, 'approve', [], dev)).toBeUndefined()
    expect(homeAnswer(asking.id, 'always', [], harnessDev)).toBeUndefined()
    expect(homeApprovalOpen(asking.id, harnessDev)).toEqual({
      kind: 'session',
      runtimeSessionId: 's1',
      projectId: 'p1',
    })
  })

  // Dec 11: a notification's Open focused a random pane of the session; it names the terminal
  // whose program waits, so that pane takes focus.
  test('Open names the terminal whose program waits', () => {
    const asking = {
      id: 'session:s3',
      who: 'Pi',
      title: 'Waiting for you',
      since: '2026-12-11T19:00:00Z',
      runtimeSessionId: 's3',
      projectId: 'p1',
      terminalId: 'term-pi',
    }
    const piDev: HomeDevSnapshot = { targets: new Map(), attention: [asking] }
    expect(homeApprovalOpen('session:s3', piDev)).toEqual({
      kind: 'session',
      runtimeSessionId: 's3',
      terminalId: 'term-pi',
    })
    // An agent that runs in no terminal asks in its session's chat.
    const { terminalId: _terminal, ...unbound } = asking
    const chatDev: HomeDevSnapshot = {
      targets: new Map(),
      attention: [{ ...unbound, chat: true }],
    }
    expect(homeApprovalOpen('session:s3', chatDev)).toEqual({
      kind: 'session',
      runtimeSessionId: 's3',
      chat: true,
    })
  })
})

describe('Needs you after the person looked', () => {
  // Dec 12: after a restart one notification stayed on the Pi session Andrew was looking at. A
  // session's dots go once one of its agent panes is focused; its Needs you item goes with them.
  test('a wait the person saw in Dev view leaves the list until the session waits again', () => {
    const approval = {
      id: 'harness-approval:run-1:req-1',
      who: 'Claude Code',
      title: 'Claude Code needs your permission to use Bash',
      runtimeSessionId: 's2',
      approval: { harnessRunId: 'run-1', generation: 1, requestId: 'req-1', effectDigest: 'd' },
    }
    const both: HomeDevSnapshot = { ...dev, attention: [...(dev.attention ?? []), approval] }
    expect(homeData({ dev: both }).approvals?.map((item) => item.id)).toEqual([
      'session:s2',
      approval.id,
    ])
    // Seen: the reply wait goes; a permission it can answer here stays until it is answered.
    expect(
      homeData({ dev: both, seen: (id) => id === 's2' }).approvals?.map((item) => item.id)
    ).toEqual([approval.id])
    expect(homeData({ dev: both, seen: () => false }).approvals).toHaveLength(2)
  })
})

describe('rows', () => {
  test('open tasks only, worded and ordered as the Tasks list', () => {
    expect(
      openTaskRows([
        task('a', 'created', '2026-11-13T09:00:00Z'),
        task('b', 'completed', '2026-11-13T11:00:00Z'),
        task('c', 'in_progress', '2026-11-12T09:00:00Z'),
        task('d', 'queued', '2026-11-13T10:00:00Z'),
      ]).map((row) => [row.id, row.status])
    ).toEqual([
      ['c', 'Working'],
      ['d', 'On hold'],
      ['a', 'On hold'],
    ])
  })

  test('a task whose agent stopped waits for the person, as the Tasks list says', () => {
    const tasks = [task('c', 'in_progress', '2026-11-12T09:00:00Z')]
    const rows = homeData({
      tasks,
      taskNote: () => ({
        text: 'Octy stopped. Open its conversation.',
        tone: 'blocked',
        stopped: true,
      }),
    }).tasks!
    expect(rows.map((row) => [row.status, row.tone])).toEqual([['Needs input', 'warning']])
    expect(homeData({ tasks }).tasks![0]!.status).toBe('Working')
  })

  test('a task whose conversation waits on the person needs input, beside its Needs you item', () => {
    const working = {
      ...task('c', 'in_progress', '2026-11-12T09:00:00Z'),
      conversation: { channelId: 'channel-1' },
    }
    const lead = [
      {
        channelId: 'channel-1',
        channelTitle: 'Release',
        dispatchId: 'd1',
        messageId: 'm1',
        approvalId: 'a1',
        prompt: 'Which branch?',
        question: true as const,
      },
    ]
    const data = homeData({ tasks: [working], lead })
    expect(data.approvals).toHaveLength(1)
    expect(data.tasks!.map((row) => row.status)).toEqual(['Needs input'])
    expect(homeData({ tasks: [working], lead: [] }).tasks![0]!.status).toBe('Working')
  })

  test('rows open their session, pull request in Source control or task', () => {
    expect(homeRowOpen('running', 's1', dev)).toEqual({
      kind: 'session',
      runtimeSessionId: 's1',
      projectId: 'p1',
    })
    expect(homeRowOpen('pull-requests', 'gl:a!1', dev)).toEqual({
      kind: 'pull-request',
      pullRequestId: 'gl:a!1',
      url: 'https://gitlab.com/a/-/merge_requests/1',
    })
    expect(homeRowOpen('tasks', 't1', dev)).toEqual({ kind: 'task', taskId: 't1' })
    expect(homeRowOpen('pull-requests', 'unknown', dev)).toEqual({
      kind: 'pull-request',
      pullRequestId: 'unknown',
    })
    expect(homeRowOpen('recent', 'unknown', dev)).toEqual({
      kind: 'session',
      runtimeSessionId: 'unknown',
    })
  })

  test('a task list that could not be read is not an empty one', () => {
    expect(homeData({ tasksFailed: true }).tasksUnavailable).toBe(true)
    // A later read that fails keeps the tasks it has.
    expect(homeData({ tasksFailed: true, tasks: [] }).tasksUnavailable).toBeUndefined()
    expect(homeData({}).tasksUnavailable).toBeUndefined()
  })

  test('sessions or approvals that could not be read are not none', () => {
    const failed: HomeDevSnapshot = { sessionsFailed: true, targets: new Map() }
    expect(homeData({ dev: failed })).toMatchObject({
      needsYouUnavailable: true,
      sessionsUnavailable: true,
    })
    // The approvals fail on their own.
    const lead = homeData({
      dev: { running: [], attention: [], targets: new Map() },
      leadFailed: true,
    })
    expect(lead.needsYouUnavailable).toBe(true)
    expect(lead.sessionsUnavailable).toBeUndefined()
    // A later read that fails keeps the rows it has, and a host with no sessions says none run.
    const kept = homeData({ dev: mergeHomeDev(dev, failed, false) })
    expect(kept.needsYouUnavailable).toBeUndefined()
    expect(kept.sessionsUnavailable).toBeUndefined()
    const none = homeData({ dev: { targets: new Map() } })
    expect(none.needsYouUnavailable).toBeUndefined()
    expect(none.sessionsUnavailable).toBeUndefined()
  })

  test('no forge connected shows Connect; missing sources keep empty states', () => {
    const data = homeData({ dev })
    expect(data.pullRequestsDisconnected).toBe(true)
    expect(data.pullRequests).toBeUndefined()
    expect(data.usage).toBeUndefined()
    expect(homeData({}).tasks).toBeUndefined()
    expect(homeData({}).approvals).toEqual([])
  })
})

describe('usage limits', () => {
  test('the Pi host spend cap shows what is left after spend and held amounts', () => {
    const notice = {
      at: '2026-11-13T10:00:00Z',
      spentMicrounits: 15_000_000,
      heldMicrounits: 2_500_000,
      capMicrounits: 25_000_000,
      alertMicrounits: 15_000_000,
    }
    expect(spendCapUsage(notice)).toEqual({
      id: 'pi-spend-cap',
      label: 'Pi · spend cap',
      percentLeft: 30,
      resets: '$15.00 of $25.00 spent',
    })
    expect(homeData({ spend: notice }).usage).toHaveLength(1)
    expect(homeData({}).usage).toBeUndefined()
    expect(spendCapUsage(undefined)).toBeUndefined()
  })
})

const NOW = Date.parse('2026-11-17T12:00:00Z')
const account = (overrides: Partial<UsageLimitAccount>): UsageLimitAccount => ({
  provider: 'claude',
  label: 'Claude',
  source: 'Claude Code sign-in',
  detected: true,
  connected: true,
  needsConsent: false,
  acceptsKey: false,
  hasKey: false,
  state: 'ok',
  windows: [],
  ...overrides,
})

describe('subscription usage on Home', () => {
  test('a connected subscription whose usage was never read is not no accounts', () => {
    const failing = account({ state: 'error', windows: [] })
    expect(homeData({ limits: [failing] }).usageUnavailable).toBe(true)
    expect(
      homeData({ limits: [account({ state: 'expired', windows: [] })] }).usageUnavailable
    ).toBe(true)
    expect(homeData({ limits: 'failed' }).usageUnavailable).toBe(true)
    // With another's figures to show, Settings says what is wrong with this one.
    const read = account({
      provider: 'codex',
      windows: [{ id: 'week', label: 'weekly', usedPercent: 40 }],
    })
    const both = homeData({ limits: [failing, read] })
    expect(both.usageUnavailable).toBeUndefined()
    const off = account({ connected: false, state: 'off', windows: [] })
    expect(homeData({ limits: [off] }).usageUnavailable).toBeUndefined()
    expect(homeData({}).usageUnavailable).toBeUndefined()
  })

  test('one entry per provider, showing its tightest window with every window in the tooltip', () => {
    const rows = limitUsage(
      [
        account({
          plan: 'Max',
          windows: [
            { id: '5h', label: '5-hour', usedPercent: 20, resetsAt: '2026-11-17T13:30:00Z' },
            { id: 'week', label: 'Week', usedPercent: 70 },
          ],
        }),
        account({
          provider: 'codex',
          label: 'ChatGPT',
          windows: [{ id: '5-hour', label: '5-hour', usedPercent: 5 }],
        }),
        account({ provider: 'cursor', label: 'Cursor', state: 'expired' }),
        account({ provider: 'opencode', label: 'OpenCode Go', connected: false, state: 'off' }),
      ],
      NOW
    )
    expect(rows).toEqual([
      {
        id: 'limit:claude',
        label: 'Claude · Week',
        percentLeft: 30,
        resets: 'Max · 5-hour 80% left, resets in 1 h 30 min · Week 30% left',
      },
      { id: 'limit:codex', label: 'ChatGPT · 5-hour', percentLeft: 95, resets: '5-hour 95% left' },
    ])
  })

  test('a subscription whose latest read failed keeps its last figures, with their age', () => {
    const rows = limitUsage(
      [
        account({
          state: 'expired',
          stale: true,
          message: 'Sign-in expired',
          fetchedAt: new Date(NOW - 3 * 3_600_000).toISOString(),
          windows: [{ id: 'week', label: 'Week', usedPercent: 40 }],
        }),
        // Failing with nothing read before: still left out.
        account({ provider: 'codex', label: 'ChatGPT', state: 'error' }),
      ],
      NOW
    )
    expect(rows).toEqual([
      {
        id: 'limit:claude',
        label: 'Claude · Week',
        percentLeft: 60,
        resets: 'Week 60% left · read 3 h ago',
      },
    ])
  })

  test('a window about to reset says a minute, never zero', () => {
    const resetsAt = new Date(NOW + 20_000).toISOString()
    const [row] = limitUsage(
      [account({ windows: [{ id: '5h', label: '5-hour', usedPercent: 50, resetsAt }] })],
      NOW
    )
    expect(row!.resets).toBe('5-hour 50% left, resets in 1 min')
  })

  test('connected subscriptions fill the widget; none leaves its Connect state', () => {
    const limits = [account({ windows: [{ id: '5h', label: '5-hour', usedPercent: 50 }] })]
    expect(homeData({ limits }).usage).toHaveLength(1)
    expect(homeData({ limits: [] }).usage).toBeUndefined()
  })
})

// Dec 2 feedback: the top bar's notifications show how long each item has waited. A source's own
// time is kept; otherwise it is when this window first saw the item, held across reads.
test('Needs you items carry when they started waiting', () => {
  const firstSeen = new Map<string, string>()
  const items = [
    { id: 'relay:r1', who: 'You', title: 'A', since: '2026-11-13T10:00:00Z', choices: [] },
    { id: 'session:s1', who: 'Claude Code', title: 'B', choices: [] },
  ]
  const first = stampNeedsYou(items, firstSeen, Date.parse('2026-12-02T10:00:00Z'))
  expect(first.map((item) => item.since)).toEqual([
    '2026-12-02T10:00:00.000Z',
    '2026-11-13T10:00:00Z',
  ])
  // Read again later: the session keeps the time it was first seen.
  const again = stampNeedsYou(items, firstSeen, Date.parse('2026-12-02T10:05:00Z'))
  expect(again[0]?.since).toBe('2026-12-02T10:00:00.000Z')
  // Answered here, then back because the answer failed: it still waits since it was first seen.
  stampNeedsYou([items[0]!], firstSeen, undefined, new Set([items[1]!.id]))
  const back = stampNeedsYou(items, firstSeen, Date.parse('2026-12-02T10:10:00Z'))
  expect(back[0]?.since).toBe('2026-12-02T10:00:00.000Z')
  // Gone, then back: it counts from its return.
  stampNeedsYou([], firstSeen)
  expect(firstSeen.size).toBe(0)
})

const items = (list: readonly unknown[]) => ({ ok: true, value: { items: list } })

test('the Dev rows carry the project names the app shows, not folder names', async () => {
  const replies: Record<string, unknown> = {
    'dev.session.list': items([{ id: 's1', projectId: 'p1', displayName: 'Fix' }]),
    'dev.project.list': items([{ id: 'p1', repoIds: ['r1'] }]),
    'dev.repo.list': items([{ id: 'r1', canonicalRoot: '/code/old-folder' }]),
    'dev.harness.runs': items([
      {
        id: 'run-1',
        runtimeSessionId: 's1',
        state: 'working',
        agentProfile: { displayName: 'Claude Code' },
        startedAt: new Date().toISOString(),
      },
    ]),
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({ workspaceId: 'w', runtimeId: 'r' }),
    execute: async ({ operation }: { operation: string }) => replies[operation] ?? items([]),
  } as unknown as Parameters<typeof readHomeDev>[0]
  const detail = async (options: Parameters<typeof readHomeDev>[1]) =>
    (await readHomeDev(runtime, { attentionOnly: true, ...options })).running?.[0]?.detail
  expect(await detail({})).toBe('old-folder')
  expect(await detail({ projectName: () => 'Renamed' })).toBe('Renamed')
  // The navigation passes the names its own lists use.
  const navigation = readFileSync(
    new URL('../src/components/workspace-navigation.tsx', import.meta.url),
    'utf8'
  )
  const call = /readHomeDev\(utilityRuntime, \{[^]*?\}\)/.exec(navigation)?.[0]
  expect(call).toContain('projectName: (id) => devProjectNames().get(id)')
})

describe('subscription usage per provider account (adea#403)', () => {
  test('each account is its own entry; the same verified account is counted once', () => {
    const window = [{ id: '5h', label: '5-hour', usedPercent: 40 }]
    const rows = limitUsage([
      account({ windows: window, identity: 'verified', accountKey: 'k1' }),
      account({
        windows: window,
        profileId: 'p1',
        profileLabel: 'Work',
        identity: 'verified',
        accountKey: 'k2',
      }),
      account({
        windows: window,
        profileId: 'p2',
        profileLabel: 'Again',
        identity: 'verified',
        accountKey: 'k1',
        sameAccountAs: 'Claude',
      }),
    ])
    expect(rows.map((row) => [row.id, row.label])).toEqual([
      ['limit:claude', 'Claude · 5-hour'],
      ['limit:claude:p1', 'Claude (Work) · 5-hour'],
    ])
  })
})

/** A runtime still binding: no scope until `bind`, then one the shell knows. */
const bindingRuntime = () => {
  let bound = false
  const asked: string[] = []
  const first = Promise.withResolvers<void>()
  const runtime = {
    ready: first.promise,
    state: () => (bound ? { status: 'ready' } : { status: 'unavailable', reason: 'unbound' }),
    preferenceScope: () =>
      bound ? { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' } : undefined,
    execute: async (command: { operation: string }) => {
      asked.push(command.operation)
      return { ok: false, error: { code: 'unavailable', message: 'no data' } }
    },
  } as unknown as DevRuntimeService
  return {
    runtime,
    asked,
    bind: () => {
      bound = true
      first.resolve()
    },
  }
}

describe('a Home opened before the shell names whose data this is', () => {
  test('its read waits for that answer instead of finding nothing', async () => {
    const { runtime, asked, bind } = bindingRuntime()
    // The Dev sources are loaded, so only the shell's answer is still missing.
    await import('@adea-ai/dev-view/home-sources')
    const read = readHomeDev(runtime)
    setTimeout(bind)
    await read
    expect(asked).toContain('dev.session.list')
  })

  test('a read nobody waits for any more never starts', async () => {
    const { runtime, asked, bind } = bindingRuntime()
    let cancelled = false
    const read = readHomeDev(runtime, { cancelled: () => cancelled })
    cancelled = true
    bind()
    expect(await read).toBeUndefined()
    expect(asked).toEqual([])
  })
})

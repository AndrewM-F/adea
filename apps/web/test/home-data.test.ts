import { describe, expect, test } from 'bun:test'
import type { TaskSummary } from '@adea-ai/types'
import type { HomeDevSnapshot } from '@adea-ai/dev-view/home-sources'
import type { CortanaProposalView } from '@adea-ai/workspace-ui/cortana-add-on'
import type { RelayApprovalRequest } from '@adea-ai/workspace-ui/platform'
import {
  homeAnswer,
  homeApprovalOpen,
  homeData,
  homeRowOpen,
  memoryProposalItems,
  openTaskRows,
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
  ({ id, title: `Task ${id}`, lifecycleState, updatedAt }) as unknown as TaskSummary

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
  test('relay requests answer with Approve or Deny', () => {
    expect(relayApprovalItems([relay])).toEqual([
      {
        id: 'relay:r1',
        who: 'You',
        title: 'Studio Mac wants to join',
        detail: 'Wants to run commands',
        choices: [
          { id: 'approve', label: 'Approve', primary: true },
          { id: 'deny', label: 'Deny' },
        ],
      },
    ])
    expect(homeAnswer('relay:r1', 'approve')).toEqual({
      kind: 'relay',
      requestId: 'r1',
      approve: true,
    })
    expect(homeAnswer('relay:r1', 'deny')).toMatchObject({ approve: false })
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
    expect(homeApprovalOpen('relay:r1', dev)).toEqual({ kind: 'threads' })
  })
})

describe('rows', () => {
  test('open tasks only, in progress first then newest', () => {
    expect(
      openTaskRows([
        task('a', 'created', '2026-11-13T09:00:00Z'),
        task('b', 'completed', '2026-11-13T11:00:00Z'),
        task('c', 'in_progress', '2026-11-12T09:00:00Z'),
        task('d', 'queued', '2026-11-13T10:00:00Z'),
      ]).map((row) => [row.id, row.status])
    ).toEqual([
      ['c', 'In progress'],
      ['d', 'Queued'],
      ['a', 'To do'],
    ])
  })

  test('rows open their session, pull request page or task', () => {
    expect(homeRowOpen('running', 's1', dev)).toEqual({
      kind: 'session',
      runtimeSessionId: 's1',
      projectId: 'p1',
    })
    expect(homeRowOpen('pull-requests', 'gl:a!1', dev)).toEqual({
      kind: 'url',
      url: 'https://gitlab.com/a/-/merge_requests/1',
    })
    expect(homeRowOpen('tasks', 't1', dev)).toEqual({ kind: 'task', taskId: 't1' })
    expect(homeRowOpen('pull-requests', 'unknown', dev)).toBeUndefined()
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

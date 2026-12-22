import { describe, expect, test } from 'bun:test'
import type { ChannelSummary } from '@adea-ai/types'
import { leadApprovalItems, readHomeLeadApprovals } from '../src/lib/home-lead'
import { homeAnswer, homeApprovalOpen, homeData } from '../src/lib/home-data'

const digest = `sha256:${'a'.repeat(64)}`
const requested = (requestId: string) => ({
  seq: 1,
  kind: 'approval.requested',
  payload: {
    requestId,
    prompt: `Push ${requestId}?`,
    effectDigest: digest,
    eligibility: { eligible: true, command: 'pi-durable.lead.approval-answer' },
  },
})
const resolved = (requestId: string) => ({
  seq: 2,
  kind: 'approval.resolved',
  payload: { requestId },
})

const machineChange = {
  ...requested('m1'),
  payload: {
    ...requested('m1').payload,
    prompt: 'Save a file on a machine: /srv/app.env',
    standingRule: {
      tool: 'octy-machines',
      action: 'dev.files.write',
      scope: 'machine:node_ab12',
      label: 'Save a file on this machine',
      short: 'save a file here',
    },
  },
}

const channel = (id: string, lifecycleState = 'active') =>
  ({ id, title: `Chat ${id}`, lifecycleState }) as unknown as ChannelSummary

function fakeClient(
  awaiting: readonly string[],
  events: Record<string, unknown[] | 'offline'>,
  calls: string[] = []
) {
  return {
    getAwaitingLeadTurns: async (workspaceId: string) => {
      calls.push(`awaiting:${workspaceId}`)
      return {
        leadTurns: awaiting.map((channelId) => ({
          channelId,
          intentId: `i-${channelId}`,
          dispatchId: `d-${channelId}`,
          messageId: `m-${channelId}`,
        })),
      }
    },
    leadTurnEvents: (_workspace: string, turn: { dispatchId: string }) => ({
      events: async () => {
        const channelId = turn.dispatchId.slice(2)
        calls.push(`events:${channelId}`)
        const found = events[channelId]
        if (found === 'offline') throw new Error('offline')
        return { events: found ?? [], nextSeq: 2, complete: true }
      },
    }),
  } as never
}

const readWith = (listRuntimeNodes: () => Promise<unknown>) =>
  readHomeLeadApprovals(
    { ...(fakeClient(['c1'], { c1: [machineChange] }) as object), listRuntimeNodes } as never,
    'w1',
    [channel('c1')]
  )

describe('lead approvals across the workspace', () => {
  test('one workspace read names the waiting turns; only those turns are read', async () => {
    const calls: string[] = []
    const found = await readHomeLeadApprovals(
      fakeClient(
        ['c1', 'c3', 'c5'],
        {
          c1: [requested('a1'), requested('a2'), resolved('a2')],
          c2: [requested('b1')],
          c3: [requested('x1')],
          c5: 'offline',
        },
        calls
      ),
      'w1',
      [channel('c1'), channel('c2'), channel('c3', 'archived'), channel('c4'), channel('c5')]
    )
    expect(found).toEqual([
      {
        channelId: 'c1',
        channelTitle: 'Chat c1',
        dispatchId: 'd-c1',
        messageId: 'm-c1',
        approvalId: 'a1',
        prompt: 'Push a1?',
        effectDigest: digest,
      },
    ])
    // No per-conversation turn reads: the archived conversation is not asked, and a failed
    // machine read drops only its own turn.
    expect(calls.toSorted()).toEqual(['awaiting:w1', 'events:c1', 'events:c5'])
  })

  test('a machine change names its machine; a failed machine read keeps the generic words', async () => {
    const node = {
      controlPlaneRuntimeNodeRefId: 'node_ab12',
      displayName: 'Studio Mac',
      pairingState: 'paired',
    }
    const [named] = await readWith(async () => ({ nodes: [node] }))
    expect(named!.prompt).toBe('Save a file on Studio Mac: /srv/app.env')
    const [generic] = await readWith(async () => {
      throw new Error('offline')
    })
    expect(generic!.prompt).toBe('Save a file on a machine: /srv/app.env')
  })

  test('nothing waiting costs the one workspace read', async () => {
    const calls: string[] = []
    expect(
      await readHomeLeadApprovals(fakeClient([], {}, calls), 'w1', [channel('c1'), channel('c2')])
    ).toEqual([])
    expect(calls).toEqual(['awaiting:w1'])
  })

  test('answers inline with the turn, the approval and its digest; clicking opens the chat', () => {
    const approval = {
      channelId: 'c1',
      channelTitle: 'Chat c1',
      dispatchId: 'd-c1',
      messageId: 'm-c1',
      approvalId: 'a1',
      prompt: 'Push a1?',
      effectDigest: digest,
    }
    const [item] = leadApprovalItems([approval])
    expect(item).toMatchObject({ who: 'Lead', lead: true, title: 'Push a1?', detail: 'Chat c1' })
    expect(homeData({ lead: [approval] }).approvals![0]!.id).toBe(item!.id)
    expect(homeAnswer(item!.id, 'deny', [approval])).toEqual({
      kind: 'lead',
      approval,
      decision: 'deny',
    })
    expect(homeAnswer(item!.id, 'deny', [])).toBeUndefined()
    expect(homeApprovalOpen(item!.id, undefined, [approval])).toEqual({
      kind: 'channel',
      channelId: 'c1',
    })
  })
})

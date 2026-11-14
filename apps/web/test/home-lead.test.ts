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

const channel = (id: string, updatedAt: string, lifecycleState = 'active') =>
  ({ id, title: `Chat ${id}`, lifecycleState, updatedAt }) as unknown as ChannelSummary

function fakeClient(turns: Record<string, { state: string; events: unknown[] }>) {
  return {
    getChannelLeadTurns: async (_workspace: string, channelId: string) => {
      const turn = turns[channelId]
      if (!turn) throw new Error('offline')
      return {
        leadTurns: [
          { state: turn.state, dispatchId: `d-${channelId}`, messageId: `m-${channelId}` },
        ],
      }
    },
    leadTurnEvents: (_workspace: string, turn: { dispatchId: string }) => ({
      events: async () => ({
        events: turns[turn.dispatchId.slice(2)]!.events,
        nextSeq: 2,
        complete: true,
      }),
    }),
  } as never
}

describe('lead approvals across the workspace', () => {
  test('collects waiting approvals from every active conversation', async () => {
    const found = await readHomeLeadApprovals(
      fakeClient({
        c1: { state: 'awaiting_input', events: [requested('a1'), requested('a2'), resolved('a2')] },
        c2: { state: 'running', events: [requested('b1')] },
        c3: { state: 'awaiting_input', events: [requested('x1')] },
      }),
      'w1',
      [
        channel('c1', '2026-11-13T10:00:00Z'),
        channel('c2', '2026-11-13T11:00:00Z'),
        channel('c3', '2026-11-13T12:00:00Z', 'archived'),
        channel('c4', '2026-11-13T09:00:00Z'),
      ]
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
    expect(item).toMatchObject({ who: 'Lead', title: 'Push a1?', detail: 'Chat c1' })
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

import { describe, expect, spyOn, test } from 'bun:test'
import { LEAD_TURN_UNREADABLE_COPY } from '@adea-ai/workspace-ui/lead-turn-unreadable'
import {
  approvalClient,
  HOST_DISPATCH,
  HOST_MESSAGE,
  hostApproval,
  hostApprovalEvents,
} from '../../../packages/api-client/tests/support/pi-host-approval'
import {
  clearRecordedToasts,
  recordedTitles,
} from '../../../packages/workspace-ui/tests/unit/toast-recorder'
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

const askedQuestion = (requestId: string, prompt: string) => ({
  seq: 1,
  kind: 'question.requested',
  payload: { requestId, questions: [{ id: 'q', prompt, required: true, kind: 'text' }] },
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
  live: readonly string[],
  events: Record<string, unknown[] | 'offline'>,
  calls: string[] = [],
  /** Conversations whose machine says their turn still runs. */
  running: readonly string[] = []
) {
  return {
    getLeadTurnStatus: async (_workspace: string, intentId: string) => {
      const channelId = intentId.slice(2)
      calls.push(`status:${channelId}`)
      return {
        leadTurn: { state: running.includes(channelId) ? 'running' : 'awaiting_input' },
      }
    },
    getActiveLeadTurns: async (workspaceId: string) => {
      calls.push(`live:${workspaceId}`)
      return {
        leadTurns: live.map((channelId) => ({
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

// adea#448: what the pinned Pi host sends, opened by the app's own client.
const hosted = async (mode: 'signed-in' | 'local', events: () => readonly unknown[]) => {
  const { client } = await approvalClient({ workspaceId: 'w1', mode, events })
  const turn = {
    channelId: 'c1',
    intentId: 'i-c1',
    dispatchId: HOST_DISPATCH,
    messageId: HOST_MESSAGE,
  }
  return Object.assign(client, {
    // Adea still records the turn as running: no window has the conversation open.
    getAwaitingLeadTurns: async () => ({ leadTurns: [] }),
    getActiveLeadTurns: async () => ({ leadTurns: [turn] }),
    getLeadTurnStatus: async () => ({ leadTurn: { ...turn, state: 'awaiting_input' } }),
    listRuntimeNodes: async () => ({
      nodes: [
        {
          controlPlaneRuntimeNodeRefId: 'RNR_Box',
          displayName: 'omarchy',
          pairingState: 'paired',
        },
      ],
    }),
  }) as never
}

describe('lead approvals across the workspace', () => {
  test('one workspace read names the live turns; only the waiting ones are read for events', async () => {
    const calls: string[] = []
    const found = await readHomeLeadApprovals(
      fakeClient(
        ['c1', 'c3', 'c4', 'c5'],
        {
          c1: [requested('a1'), requested('a2'), resolved('a2')],
          c2: [requested('b1')],
          c3: [requested('x1')],
          c4: [requested('y1')],
          c5: 'offline',
        },
        calls,
        ['c4']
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
    expect(calls.toSorted()).toEqual([
      'events:c1',
      'events:c5',
      'live:w1',
      'status:c1',
      'status:c4',
      'status:c5',
    ])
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
    expect(calls).toEqual(['live:w1'])
  })

  test.each(['signed-in', 'local'] as const)(
    '%s: an approval the Pi host asks reaches Home with its conversation closed',
    async (mode) => {
      const client = await hosted(mode, () => hostApprovalEvents.slice(0, 1))
      const [found] = await readHomeLeadApprovals(client, 'w1', [channel('c1')])
      expect(found).toMatchObject({
        approvalId: hostApproval.requestId,
        effectDigest: hostApproval.effectDigest,
        prompt: 'Type into a terminal on omarchy: "echo hi\\n"',
      })
      expect(homeData({ lead: [found!] }).approvals![0]!.title).toBe(found!.prompt)
    }
  )

  test('a waiting turn that cannot be read is logged and toasted once, however often it is read', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => undefined)
    clearRecordedToasts()
    try {
      const [asked] = hostApprovalEvents
      const client = await hosted('signed-in', () => [
        { ...asked, payload: { ...asked!.payload, newField: 1 } },
      ])
      expect(await readHomeLeadApprovals(client, 'w1', [channel('c1')])).toEqual([])
      expect(await readHomeLeadApprovals(client, 'w1', [channel('c1')])).toEqual([])
      expect(log.mock.calls).toEqual([
        [
          'ADEA lead turn: events could not be read',
          {
            dispatchId: HOST_DISPATCH,
            reason: 'event 0 (approval.requested): interaction.newField: unknown key',
          },
        ],
      ])
      expect(recordedTitles()).toEqual([LEAD_TURN_UNREADABLE_COPY])
    } finally {
      log.mockRestore()
    }
  })

  test('an open question asks for a reply and opens its chat; an answered or expired one is gone', async () => {
    const waits = await readHomeLeadApprovals(
      fakeClient(['c1', 'c2'], {
        c1: [
          askedQuestion('q1', 'Which branch?'),
          { seq: 2, kind: 'question.resolved', payload: { requestId: 'q1' } },
          askedQuestion('q2', 'Which day?'),
          { seq: 4, kind: 'question.expired', payload: { requestId: 'q2' } },
          askedQuestion('q3', 'Which name?'),
        ],
        c2: [requested('a1')],
      }),
      'w1',
      [channel('c1'), channel('c2')]
    )
    expect(waits.map((wait) => wait.approvalId)).toEqual(['q3', 'a1'])
    const [question, approval] = homeData({ lead: waits }).approvals!
    expect(question).toMatchObject({
      lead: true,
      title: 'Which name?',
      detail: 'Chat c1',
      need: 'Reply',
      choices: [],
    })
    expect(approval).toMatchObject({ need: 'Approval' })
    expect(homeAnswer(question!.id, 'approve', waits)).toBeUndefined()
    expect(homeApprovalOpen(question!.id, undefined, waits)).toEqual({
      kind: 'channel',
      channelId: 'c1',
    })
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

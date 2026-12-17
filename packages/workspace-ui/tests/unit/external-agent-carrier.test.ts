// The window's side of a signed-in workspace's external agents (#387): which messages this desktop
// still hands to its agent, and that the answers it opened are posted.
import { describe, expect, test } from 'bun:test'
import type { OpenedMessage } from '@adea-ai/types'

import {
  historyBefore,
  messagesToDeliver,
  startExternalAgentCarrier,
} from '../../src/external-agent-carrier'

const NOW = Date.parse('2026-12-17T20:00:00Z')

function message(
  sequence: number,
  sender: OpenedMessage['sender'],
  bodyText: string | undefined,
  extra: Partial<OpenedMessage> = {}
): OpenedMessage {
  return {
    artifactIds: [],
    channelId: 'chn',
    createdAt: new Date(NOW - 60_000).toISOString(),
    deleted: false,
    id: `msg-${sequence}`,
    mentions: [],
    sender,
    sequence,
    updatedAt: new Date(NOW).toISOString(),
    version: 1,
    workspaceId: 'wrk',
    ...(bodyText === undefined ? {} : { bodyText }),
    ...extra,
  }
}

const person = { kind: 'user', userId: 'usr' } as const
const agent = { kind: 'agent', agentId: 'agt' } as const

describe('messages a signed-in desktop hands to its external agent', () => {
  test('only the person’s new, readable messages, and those still waiting for their text', () => {
    const page = [
      message(1, person, 'Old', { createdAt: new Date(NOW - 2 * 86_400_000).toISOString() }),
      message(2, person, 'Handed out'),
      message(3, agent, 'An answer'),
      message(4, person, 'Waiting after a restart'),
      message(5, person, undefined),
      message(6, person, 'In a thread', { threadRootMessageId: 'msg-2' }),
      message(7, person, 'New'),
    ]
    const handedOut = new Map([
      ['msg-2', 'sent'],
      ['msg-4', 'queued'],
    ])
    expect(messagesToDeliver(page, handedOut, NOW).map((entry) => entry.id)).toEqual([
      'msg-4',
      'msg-7',
    ])
    expect(historyBefore(page, page[6]!)).toEqual([
      { role: 'person', text: 'Old' },
      { role: 'person', text: 'Handed out' },
      { role: 'agent', text: 'An answer' },
      { role: 'person', text: 'Waiting after a restart' },
    ])
  })

  test('a pass delivers the new message and posts the held answer', async () => {
    const delivered: unknown[] = []
    const posted: unknown[] = []
    const reply = {
      relayReplyId: 'rep',
      agentId: 'agt',
      channelId: 'chn',
      messageId: 'msg-2',
      replyId: 'r1',
      text: 'Hello',
    }
    let held = [reply]
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      workspaceId: 'wrk',
      now: () => NOW,
      client: {
        signedInExternalAgentLinks: async () => [
          {
            agentId: 'agt',
            provider: 'grok_bot',
            state: 'ready',
            webhookSet: true,
            capabilities: {
              sharedContext: true,
              progress: false,
              cancel: false,
              multipleAgents: false,
              replyNeedsApproval: false,
              inbound: 'device_webhook',
            },
          },
        ],
        listChannels: async () =>
          [{ id: 'chn', kind: 'direct_agent', agentId: 'agt', lifecycleState: 'active' }] as never,
        listMessages: async () => ({
          messages: [message(1, agent, 'Hi'), message(2, person, 'Ping')],
        }),
        channelExternalDeliveries: async () => ({ deliveries: [] }),
        deliverExternalAgentMessage: async (_workspace, input) => {
          delivered.push(input)
          return { messageId: input.messageId, state: 'queued', failureCode: null, late: false }
        },
        heldExternalAgentReplies: async () => held,
        postExternalAgentReply: async (_workspace, entry) => {
          posted.push(entry)
          held = []
          done.resolve()
          return {} as never
        },
      },
    })
    await done.promise
    stop()
    expect(delivered).toEqual([
      {
        agentId: 'agt',
        channelId: 'chn',
        messageId: 'msg-2',
        text: 'Ping',
        history: [{ role: 'agent', text: 'Hi' }],
      },
    ])
    expect(posted).toEqual([reply])
  })
})

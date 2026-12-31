// The window's side of a signed-in workspace's external agents (#387): which messages this desktop
// still hands to its agent, and that the answers it opened are posted.
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { OpenedMessage } from '@adea-ai/types'

import {
  historyBefore,
  messagesToDeliver,
  startExternalAgentCarrier,
  watchWaitingLinks,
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

/** The linked agent as the workspace lists it: it answers on `usr`'s account. */
const linkedAgent = { id: 'agt', name: 'Grok', external: { ownerUserId: 'usr' } } as never

const group = (extra: object = {}) =>
  ({
    id: 'grp',
    kind: 'group',
    lifecycleState: 'active',
    participants: [
      { kind: 'user', userId: 'usr' },
      { kind: 'user', userId: 'usr-2' },
      { kind: 'agent', agentId: 'octy' },
      { kind: 'agent', agentId: 'agt' },
    ],
    title: 'Launch',
    workspaceId: 'wrk',
    ...extra,
  }) as never

const turn = (id: string, triggerMessageId: string, extra: object = {}) =>
  ({
    addresserUserId: 'usr',
    agentId: 'agt',
    createdAt: new Date(NOW - 60_000).toISOString(),
    id,
    state: 'dispatching',
    triggerMessageId,
    ...extra,
  }) as never

const groupReply = (relayReplyId: string, extra: object) => ({
  agentId: 'agt',
  channelId: 'grp',
  messageId: 'msg-3',
  relayReplyId,
  replyId: relayReplyId,
  text: 'Hello',
  ...extra,
})

const chat = (id: string) => ({
  agentId: 'agt',
  id,
  kind: 'direct_agent',
  lifecycleState: 'active',
  workspaceId: 'wrk',
})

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
      message(8, { kind: 'user', userId: 'usr-2' }, 'From a coworker'),
    ]
    const handedOut = new Map([
      ['msg-2', 'sent'],
      ['msg-4', 'queued'],
    ])
    expect(messagesToDeliver(page, handedOut, NOW, 'usr').map((entry) => entry.id)).toEqual([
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
      agents: () => [linkedAgent],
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
        dropExternalAgentReply: async () => {},
        listAddressedTurns: async () => ({ nextAfter: null, turns: [] }),
        cancelAddressedTurn: async () => ({}) as never,
        getMessage: async () => ({}) as never,
        deliverExternalAgentGroupMessage: async () => ({}) as never,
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

  const COWORKER = { kind: 'user', userId: 'usr-2' } as const
  const link = {
    agentId: 'agt',
    capabilities: {},
    provider: 'grok_bot',
    state: 'ready',
    webhookSet: true,
  } as never
  const timeline = [
    message(1, COWORKER, 'Numbers are in'),
    message(2, { agentId: 'octy', kind: 'agent' }, 'Looks good'),
    message(3, person, 'Grok, agree?'),
    message(4, person, 'Answered already'),
  ]
  const groupClient = (over: object) =>
    ({
      cancelAddressedTurn: async () => ({}),
      channelExternalDeliveries: async () => ({ deliveries: [] }),
      deliverExternalAgentGroupMessage: async () => ({}),
      dropExternalAgentReply: async () => undefined,
      getMessage: async (_workspace: string, id: string) => ({
        message: timeline.find((entry) => entry.id === id),
      }),
      getGroupStanding: async () => ({ standing: { channelId: 'grp', members: [] } }),
      heldExternalAgentReplies: async () => [],
      listAddressedTurns: async () => ({ nextAfter: null, turns: [] }),
      listChannels: async () => [],
      listMessages: async (
        _workspace: string,
        _channel: string,
        options: { beforeSequence?: number }
      ) => ({
        messages: timeline.filter(({ sequence }) => sequence < (options.beforeSequence ?? 99)),
      }),
      postExternalAgentReply: async () => ({}),
      signedInExternalAgentLinks: async () => [link],
      ...over,
    }) as never

  /** The direct-chat messages one pass hands over. */
  const directPass = async (agents: () => readonly never[]) => {
    const delivered: string[] = []
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      agents,
      client: groupClient({
        deliverExternalAgentMessage: async (_: string, input: { messageId: string }) =>
          void delivered.push(input.messageId),
        heldExternalAgentReplies: async () => {
          done.resolve()
          return []
        },
        listChannels: async () => [
          { agentId: 'agt', id: 'chn', kind: 'direct_agent', lifecycleState: 'active' },
        ],
      }),
      now: () => NOW,
      workspaceId: 'wrk',
    })
    await done.promise
    stop()
    return delivered
  }

  test('in its direct chat, only messages of the person who linked it are handed over', async () => {
    expect(await directPass(() => [linkedAgent])).toEqual(['msg-3', 'msg-4'])
    // Until the workspace says whose agent it is, nothing is handed over.
    expect(await directPass(() => [])).toEqual([])
  })

  test('a file is read only by what its owner published, never by what a coworker’s record points at', async () => {
    const mine = { kind: 'user', userId: 'usr' }
    const theirs = { kind: 'user', userId: 'usr-2' }
    const file = {
      location: { reference: 'octy-result/abc' },
      mediaType: 'text/plain',
      sizeBytes: 3,
    }
    const url = 'https://example.com/report'
    const delivered: { attachments?: unknown }[] = []
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      agents: () => [linkedAgent],
      client: groupClient({
        deliverExternalAgentMessage: async (_: string, input: { attachments?: unknown }) =>
          void delivered.push(input),
        heldExternalAgentReplies: async () => {
          done.resolve()
          return []
        },
        listArtifactsByIds: async () => [
          { ...file, filename: 'mine.txt', id: 'art-1', owner: mine, provenance: {} },
          { ...file, filename: 'my link', id: 'art-2', owner: mine, provenance: { url } },
          {
            ...file,
            filename: 'sealed',
            id: 'art-3',
            owner: mine,
            provenance: { details: { url } },
          },
          { ...file, filename: 'theirs.txt', id: 'art-4', owner: theirs, provenance: {} },
          { ...file, filename: 'their link', id: 'art-5', owner: theirs, provenance: { url } },
          { ...file, filename: 'agent', id: 'art-6', owner: agent, provenance: {} },
        ],
        listChannels: async () => [
          { agentId: 'agt', id: 'chn', kind: 'direct_agent', lifecycleState: 'active' },
        ],
        listMessages: async () => ({
          messages: [message(1, person, 'See these', { artifactIds: ['a', 'b'] })],
        }),
      }),
      now: () => NOW,
      workspaceId: 'wrk',
    })
    await done.promise
    stop()
    const told = { mimeType: 'text/plain', sizeBytes: 3 }
    expect(delivered[0]?.attachments).toEqual([
      { ...told, artifactId: 'art-1', name: 'mine.txt' },
      { ...told, name: 'my link', reference: url },
      { ...told, name: 'sealed', reference: url },
      { ...told, name: 'theirs.txt' },
      { ...told, name: 'their link' },
      { ...told, name: 'agent' },
    ])
  })

  test('in a group, only a live turn that asks the agent is handed over, with who said what', async () => {
    const delivered: { messageId: string }[] = []
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      agents: () =>
        [
          { id: 'agt', name: 'Grok' },
          { id: 'octy', name: 'Octy' },
        ] as never,
      channels: () => [group(), group({ id: 'other', participants: [] })],
      client: groupClient({
        deliverExternalAgentGroupMessage: async (_: string, input: { messageId: string }) => {
          delivered.push(input)
        },
        heldExternalAgentReplies: async () => {
          done.resolve()
          return []
        },
        listAddressedTurns: async (_: string, channelId: string) => {
          expect(channelId).toBe('grp')
          return {
            nextAfter: null,
            turns: [
              turn('t-octy', 'msg-3', { agentId: 'octy' }),
              turn('t-1', 'msg-3'),
              turn('t-2', 'msg-4', { state: 'responded' }),
              turn('t-3', 'msg-4', { state: 'cancelled' }),
              turn('t-4', 'msg-4', { createdAt: new Date(NOW - 2 * 86_400_000).toISOString() }),
            ],
          }
        },
      }),
      now: () => NOW,
      workspaceId: 'wrk',
    })
    await done.promise
    stop()
    expect(delivered).toEqual([
      {
        agentId: 'agt',
        channelId: 'grp',
        group: { addressed: ['Octy', 'Grok'], participants: ['Octy', 'Grok'], title: 'Launch' },
        history: [
          { author: 'Coworker', role: 'person', text: 'Numbers are in' },
          { author: 'Octy', role: 'agent', text: 'Looks good' },
        ],
        messageId: 'msg-3',
        text: 'Grok, agree?',
      } as never,
    ])
  })

  test('in a group, a file goes by its name only, with nothing to read it by', async () => {
    const delivered: { attachments?: unknown }[] = []
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      channels: () => [group()],
      client: groupClient({
        deliverExternalAgentGroupMessage: async (_: string, input: { attachments?: unknown }) => {
          delivered.push(input)
        },
        getMessage: async () => ({ message: { ...timeline.at(-1), artifactIds: ['art'] } }),
        heldExternalAgentReplies: async () => {
          done.resolve()
          return []
        },
        listAddressedTurns: async () => ({ nextAfter: null, turns: [turn('t-1', 'msg-4')] }),
        listArtifactsByIds: async () => [
          {
            filename: 'budget.xlsx',
            location: { reference: '/Users/morgan/budget.xlsx' },
            mediaType: 'application/vnd.ms-excel',
            sizeBytes: 12,
          },
        ],
      }),
      now: () => NOW,
      workspaceId: 'wrk',
    })
    await done.promise
    stop()
    expect(delivered[0]?.attachments).toEqual([
      { mimeType: 'application/vnd.ms-excel', name: 'budget.xlsx', sizeBytes: 12 },
    ])
  })

  test.each([
    ['someone', { kind: 'user', userId: 'new' }],
    ['the agent itself', agent],
  ])('in a group, what was said before %s joined is not handed over', async (_who, participant) => {
    const delivered: { history: unknown }[] = []
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      channels: () => [group()],
      client: groupClient({
        deliverExternalAgentGroupMessage: async (_: string, input: { history: unknown }) => {
          delivered.push(input)
        },
        getGroupStanding: async () => ({
          standing: {
            channelId: 'grp',
            members: [{ inForce: true, joinedSequence: 3, participant }],
          },
        }),
        heldExternalAgentReplies: async () => {
          done.resolve()
          return []
        },
        listAddressedTurns: async () => ({ nextAfter: null, turns: [turn('t-1', 'msg-3')] }),
      }),
      now: () => NOW,
      workspaceId: 'wrk',
    })
    await done.promise
    stop()
    expect(delivered.map((entry) => entry.history)).toEqual([[]])
  })

  test('an answer its group refuses is dropped, and never holds back the next one', async () => {
    const dropped: string[] = []
    const posted: string[] = []
    const done = Promise.withResolvers<void>()
    const stop = startExternalAgentCarrier({
      channels: () => [],
      client: groupClient({
        dropExternalAgentReply: async (_: string, id: string) => void dropped.push(id),
        heldExternalAgentReplies: async () => [
          groupReply('ended', { group: true }),
          groupReply('offline', { group: true }),
          groupReply('direct', {}),
          groupReply('fine', { group: true }),
        ],
        postExternalAgentReply: async (_: string, entry: { relayReplyId: string }) => {
          if (entry.relayReplyId === 'ended') throw new ApiClientError('ended', 409, 'turn_ended')
          if (entry.relayReplyId === 'offline') throw new ApiClientError('later', 503)
          if (entry.relayReplyId === 'direct') throw new ApiClientError('gone', 404, 'not_found')
          posted.push(entry.relayReplyId)
          done.resolve()
        },
      }),
      now: () => NOW,
      workspaceId: 'wrk',
    })
    await done.promise
    stop()
    expect(dropped).toEqual(['ended'])
    expect(posted).toEqual(['fine'])
  })

  /** A carrier over an agent's chats, whose messages and newest sequences the test sets. */
  function carry(chats: ReturnType<typeof chat>[]) {
    const started = Date.now()
    const state = {
      chats,
      delivered: [] as string[],
      latest: {} as Record<string, number>,
      messages: {} as Record<string, OpenedMessage[]>,
      reads: [] as string[],
    }
    const stop = startExternalAgentCarrier({
      agents: () => [linkedAgent],
      channels: () => state.chats as never,
      client: groupClient({
        channelExternalDeliveries: async () => ({
          deliveries: state.delivered.map((entry) => ({
            messageId: entry.split(':')[1]!,
            state: 'sent',
          })),
        }),
        deliverExternalAgentMessage: async (
          _: string,
          input: { channelId: string; messageId: string }
        ) => void state.delivered.push(`${input.channelId}:${input.messageId}`),
        listChannels: async () => chats,
        listMessages: async (_: string, channelId: string) => {
          state.reads.push(channelId)
          return { messages: state.messages[channelId] ?? [] }
        },
      }),
      latestSequence: (channelId) => state.latest[channelId],
      now: () => NOW + (Date.now() - started),
      workspaceId: 'wrk',
    })
    return { state, stop }
  }

  describe('an agent with several chats', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })
    afterEach(() => {
      jest.useRealTimers()
    })
    test('each chat’s messages are handed over, a chat started a moment ago included', async () => {
      const { state, stop } = carry([chat('one'), chat('two')])
      state.messages.two = [message(2, person, 'In the second chat')]
      await jest.advanceTimersByTimeAsync(0)
      expect(state.delivered).toEqual(['two:msg-2'])
      state.chats = [...state.chats, chat('three')]
      state.messages.three = [message(3, person, 'In a new chat')]
      state.latest.three = 3
      await jest.advanceTimersByTimeAsync(60_000)
      stop()
      expect(state.delivered).toEqual(['two:msg-2', 'three:msg-3'])
    })

    test('a chat with nothing new waits its turn instead of being read on every pass', async () => {
      const chats = Array.from({ length: 10 }, (_, index) => chat(`chat-${index}`))
      const { state, stop } = carry(chats)
      await jest.advanceTimersByTimeAsync(0)
      expect(state.reads).toHaveLength(10)
      state.reads.length = 0
      state.latest['chat-7'] = 4
      state.messages['chat-7'] = [message(4, person, 'New')]
      await jest.advanceTimersByTimeAsync(60_000)
      expect(state.delivered).toEqual(['chat-7:msg-4'])
      expect(state.reads.length).toBeLessThanOrEqual(2)
      // Even a message the window never heard of is found once each chat had its turn, one a minute.
      state.reads.length = 0
      state.messages['chat-5'] = [message(5, person, 'Unheard of')]
      await jest.advanceTimersByTimeAsync(11 * 60_000)
      stop()
      expect(state.delivered).toContain('chat-5:msg-5')
      expect(state.reads.length).toBeLessThanOrEqual(12)
    })
  })

  describe('how often Adea is asked', () => {
    const direct = {
      id: 'chn',
      kind: 'direct_agent',
      agentId: 'agt',
      lifecycleState: 'active',
      workspaceId: 'wrk',
    } as never
    /** Runs the carrier for `ms` of fake time, a pass every 3 s, and counts what Adea is asked. */
    async function carried(
      ms: number,
      over: object,
      options: { channels?: never[]; activity?: (at: number) => unknown } = {}
    ) {
      jest.useFakeTimers()
      let at = NOW
      const asked = { channels: 0, messages: 0, posts: 0 }
      const count = <T>(key: keyof typeof asked, answer: () => T) => {
        asked[key] += 1
        return answer()
      }
      const listeners = new Set<() => void>()
      let lastActivity: unknown = options.activity?.(0) ?? 0
      const stop = startExternalAgentCarrier({
        activity: () => options.activity?.(at - NOW) ?? 0,
        subscribeActivity: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        agents: () => [linkedAgent],
        channels: () => options.channels ?? [direct],
        client: groupClient({
          listChannels: async () => count('channels', () => []),
          listMessages: async () => count('messages', () => ({ messages: [] })),
          postExternalAgentReply: async () =>
            count('posts', () => {
              throw new ApiClientError('gone', 404, 'not_found')
            }),
          ...over,
        }),
        now: () => at,
        workspaceId: 'wrk',
      })
      try {
        for (; at - NOW < ms; at += 3_000) {
          const nextActivity = options.activity?.(at - NOW) ?? 0
          if (nextActivity !== lastActivity) {
            lastActivity = nextActivity
            for (const listener of listeners) listener()
          }
          for (let step = 0; step < 30; step += 1) await Promise.resolve()
          jest.advanceTimersByTime(3_000)
        }
      } finally {
        stop()
        jest.useRealTimers()
      }
      return asked
    }

    test('a quiet chat is read once a minute, and at once when a message arrives', async () => {
      expect(await carried(600_000, {})).toMatchObject({ channels: 0, messages: 10 })
      expect(
        await carried(60_000, {}, { activity: (at) => (at >= 30_000 ? 'message' : 'none') })
      ).toMatchObject({ messages: 2 })
    })

    test('an agent with no chat yet asks for the conversations every 30 s, not on every pass', async () => {
      const asked = await carried(600_000, {}, { channels: [] })
      expect(asked.messages).toBe(0)
      expect(asked.channels).toBeLessThanOrEqual(20)
    })

    test('an answer Adea keeps refusing is posted ever more rarely', async () => {
      const asked = await carried(3_600_000, {
        heldExternalAgentReplies: async () => [groupReply('direct', {})],
      })
      expect(asked.posts).toBeGreaterThan(5)
      expect(asked.posts).toBeLessThan(20)
    })

    test('a message not opened yet is read again on the next fallback pass', async () => {
      let reads = 0
      const asked = await carried(120_000, {
        listMessages: async () => {
          reads += 1
          return { messages: [message(1, person, undefined)] }
        },
      })
      expect(asked.messages).toBe(0)
      expect(reads).toBeGreaterThanOrEqual(2)
    })
  })

  describe('push wake and two-way link posts', () => {
    test('mirrored user messages from external agent are never re-delivered to the webhook', () => {
      const mirrored: OpenedMessage = {
        ...message(1, person, 'Typed in Grok Bot'),
        externalSessionRef: 'external-agent:11111111-2222-3333-4444-555555555555',
      }
      const normal = message(2, person, 'Typed in ADEA')
      expect(messagesToDeliver([mirrored, normal], new Map(), NOW, 'usr').map((m) => m.id)).toEqual(
        ['msg-2']
      )
    })

    test('shell push event wakes postHeld immediately and posts link posts in order without duplicates', async () => {
      let firePush: (() => void) | undefined
      const held: Array<{
        relayReplyId: string
        agentId: string
        replyId: string
        text: string
        role: 'assistant' | 'user'
        post: true
      }> = []
      const posted: Array<{ replyId: string; role?: string; channelId?: string }> = []
      const direct = {
        id: 'chn-direct',
        kind: 'direct_agent',
        agentId: 'agt',
        lifecycleState: 'active',
        workspaceId: 'wrk',
      } as never
      const stop = startExternalAgentCarrier({
        workspaceId: 'wrk',
        agents: () => [linkedAgent],
        channels: () => [direct],
        client: groupClient({
          heldExternalAgentReplies: async () => [...held],
          onExternalAgentRepliesWaiting: (_workspaceId: string, listener: () => void) => {
            firePush = listener
            return () => {
              firePush = undefined
            }
          },
          postExternalAgentReply: async (
            _workspaceId: string,
            reply: { relayReplyId: string; replyId: string; role?: string },
            channelId?: string
          ) => {
            posted.push({ replyId: reply.replyId, role: reply.role, channelId })
            const idx = held.findIndex((h) => h.relayReplyId === reply.relayReplyId)
            if (idx >= 0) held.splice(idx, 1)
            return {} as never
          },
        }),
      })
      try {
        await Promise.resolve()
        await Promise.resolve()
        expect(posted).toEqual([])
        expect(firePush).toBeDefined()

        // Push two link posts (mirrored user message + assistant reply) — delivered immediately without waiting 60s.
        held.push(
          {
            relayReplyId: 'rpl-1',
            agentId: 'agt',
            replyId: 'post-user-1',
            text: 'Hello from Grok Bot',
            role: 'user',
            post: true,
          },
          {
            relayReplyId: 'rpl-2',
            agentId: 'agt',
            replyId: 'post-asst-1',
            text: 'Answer from Grok Bot',
            role: 'assistant',
            post: true,
          }
        )
        firePush!()
        for (let i = 0; i < 20; i += 1) await Promise.resolve()
        expect(posted).toEqual([
          { replyId: 'post-user-1', role: 'user', channelId: 'chn-direct' },
          { replyId: 'post-asst-1', role: 'assistant', channelId: 'chn-direct' },
        ])
      } finally {
        stop()
      }
    })
  })
})

describe('links waiting for their first answer', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  test('the roster is read again once the agent answered, and then nothing is looked at', async () => {
    const states: Record<string, string> = { bot: 'pending', dot: 'pending' }
    const looked: string[] = []
    let refreshed = 0
    const stop = watchWaitingLinks({
      agentIds: ['bot', 'dot', 'elsewhere'],
      client: {
        externalAgentLink: async (_: string, agentId: string) => {
          looked.push(agentId)
          // Linked from another machine: this one holds nothing of it.
          if (agentId === 'elsewhere') throw new ApiClientError('not_found', 404, 'not_found')
          return { link: { agentId, state: states[agentId] } }
        },
      } as never,
      onAnswered: () => (refreshed += 1),
      workspaceId: 'wrk',
    })
    await jest.advanceTimersByTimeAsync(5_000)
    expect(looked).toEqual(['bot', 'dot', 'elsewhere'])
    expect(refreshed).toBe(0)
    states.bot = 'ready'
    await jest.advanceTimersByTimeAsync(5_000)
    expect(refreshed).toBe(1)
    looked.length = 0
    await jest.advanceTimersByTimeAsync(5_000)
    expect(looked).toEqual(['dot'])
    stop()
    await jest.advanceTimersByTimeAsync(30_000)
    expect(looked).toEqual(['dot'])
  })
})

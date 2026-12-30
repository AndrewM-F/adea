// External-agent polling work is bounded by the replies and hand-overs it carries: each sealed
// reply is opened once per collect, part grouping is indexed once, and one delivery changing
// prunes only its own hand-over rather than scanning every queued message.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
  EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
  newExternalAgentRecipientKeyPair,
  sealExternalAgentReply,
  type ApiExternalAgentReply,
} from '@adea-ai/api-client/external-agents'

import type { ExternalAgentCloud } from '../shell/src/local-agent/external-agents'
import { createSignedInExternalAgents } from '../shell/src/local-agent/signed-in-external-agents'
import {
  openLocalAgentStore,
  type ExternalAgentTables,
  type StoredExternalDelivery,
} from '../shell/src/local-agent/store'

const stamp = '2026-12-30T00:00:00.000Z'
const workspaceId = 'wrk-cost'
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

function memorySecrets() {
  const map = new Map<string, string>()
  return {
    get: (account: string) => map.get(account),
    set: (account: string, value: string) => void map.set(account, value),
    delete: (account: string) => void map.delete(account),
  }
}

function setupLinks(count: number) {
  const store = openLocalAgentStore(':memory:')
  cleanups.push(() => store.close())
  const secrets = memorySecrets()
  const links: { agentId: string; connectionId: string; publicKey: string }[] = []
  for (let index = 0; index < count; index += 1) {
    const agentId = `agent-cost-${index}`
    const connectionId = `connection-cost-${index}`
    links.push({ agentId, connectionId, publicKey: '' })
    store.signedIn.insertExternalLink({
      agentId,
      connectionId,
      provider: 'grok_bot',
      state: 'ready',
      workspaceId,
      webhookSet: true,
      createdAt: stamp,
      updatedAt: stamp,
    })
    secrets.set(
      `${connectionId}:webhook`,
      JSON.stringify({ url: 'https://grok.test/routines/abc/webhook', key: 'routine-key' })
    )
  }
  return { store, secrets, links }
}

async function sealReply(
  connectionId: string,
  publicKey: string,
  replyId: string,
  input: {
    deliveryKey?: string
    text: string
    role?: 'assistant' | 'user'
    sequence?: number
    of?: number
    sequenceId?: string
  }
): Promise<ApiExternalAgentReply> {
  const deliveryKey = input.deliveryKey ?? EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY
  return {
    id: `relay-${replyId}`,
    deliveryKey,
    purpose: 'message',
    conversationRef: EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
    replyId,
    sealed: await sealExternalAgentReply({
      recipientKey: publicKey,
      connectionId,
      deliveryKey,
      reply: {
        schemaVersion: 'external-agent-reply/v1',
        text: input.text,
        replyId,
        receivedAt: stamp,
        ...(input.role ? { role: input.role } : {}),
        ...(input.sequence ? { sequence: input.sequence } : {}),
        ...(input.of ? { of: input.of } : {}),
        ...(input.sequenceId ? { sequenceId: input.sequenceId } : {}),
      },
    }),
    late: false,
    createdAt: stamp,
  }
}

describe('external agent relay polling cost', () => {
  test('collect opens each sealed reply once and keeps multi-part order and drop handling', async () => {
    const { store, secrets, links } = setupLinks(1)
    const link = links[0]!
    const keys = await newExternalAgentRecipientKeyPair()
    link.publicKey = keys.publicKey
    secrets.set(`${link.connectionId}:reply-key`, keys.privateKey)

    const replies: ApiExternalAgentReply[] = []
    for (let index = 0; index < 12; index += 1) {
      replies.push(
        await sealReply(link.connectionId, keys.publicKey, `post-${index}`, {
          text: `Message ${index}`,
          role: index % 2 === 0 ? 'assistant' : 'user',
        })
      )
    }
    // The relay lists multi-part answers in arrival order; collect must show them in sequence.
    for (const part of [3, 1, 2]) {
      replies.push(
        await sealReply(link.connectionId, keys.publicKey, `part-${part}`, {
          text: `Part ${part}`,
          sequence: part,
          of: 3,
          sequenceId: 'answer-1',
        })
      )
    }
    const corrupted: ApiExternalAgentReply = {
      id: 'relay-broken',
      deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
      purpose: 'message',
      conversationRef: EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
      replyId: 'post-broken',
      sealed: { enc: 'AAAA', ciphertext: 'AAAA' },
      late: false,
      createdAt: stamp,
    }
    const validReplies = replies.length
    replies.push(corrupted)

    const acknowledged: string[] = []
    const cloud: ExternalAgentCloud = async (method, path, body) => {
      if (method === 'GET' && path.endsWith('/replies')) return { status: 200, body: { replies } }
      if (method === 'POST' && path.endsWith('/replies/ack')) {
        const ids = (body as { replyIds: string[] }).replyIds
        acknowledged.push(...ids)
        return { status: 200, body: { removed: ids.length } }
      }
      return { status: 404, body: {} }
    }
    const lines: string[] = []
    const agents = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => cloud,
      secrets,
      log: (line) => lines.push(line),
    })
    cleanups.push(() => agents.stop())

    const decode = spyOn(TextDecoder.prototype, 'decode')
    let decodes = 0
    try {
      await agents.tick()
      decodes = decode.mock.calls.length
    } finally {
      decode.mockRestore()
    }

    // One HPKE open and JSON decode per valid sealed reply; the broken one was tried once and dropped.
    expect(decodes).toBe(validReplies)
    const held = agents.held(workspaceId)
    expect(held).toHaveLength(validReplies)
    expect(held.some((entry) => entry.replyId === 'post-broken')).toBe(false)
    expect(acknowledged).toEqual(['relay-broken'])
    expect(lines.some((line) => line.includes('did not open; dropped'))).toBe(true)
    const partOrder = held
      .map((entry) => entry.replyId)
      .filter((replyId) => replyId.startsWith('part-'))
    expect(partOrder).toEqual(['part-1', 'part-2', 'part-3'])
    expect(held.find((entry) => entry.replyId === 'post-0')).toMatchObject({
      text: 'Message 0',
      role: 'assistant',
      post: true,
    })
  })

  test('many queued hand-overs send with linear lookup work and keep each message intact', async () => {
    const agentCount = 2
    const messagesPerAgent = 32
    const total = agentCount * messagesPerAgent
    const { store, secrets, links } = setupLinks(agentCount)

    let deliveryLookups = 0
    let linkLookups = 0
    const base = store.signedIn
    const tables: ExternalAgentTables = {
      ...base,
      externalDelivery: (deliveryKey: string) => {
        deliveryLookups += 1
        return base.externalDelivery(deliveryKey)
      },
      externalLink: (agentId: string) => {
        linkLookups += 1
        return base.externalLink(agentId)
      },
    }
    const cloud: ExternalAgentCloud = async (method, path) => {
      if (method === 'GET' && path.endsWith('/replies'))
        return { status: 200, body: { replies: [] } }
      if (method === 'POST' && path.endsWith('/deliveries')) {
        return { status: 200, body: { delivery: { state: 'queued' } } }
      }
      if (method === 'POST' && path.includes('/deliveries/')) return { status: 200, body: {} }
      return { status: 404, body: {} }
    }
    const sentBodies = new Map<string, Record<string, unknown>>()
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (typeof body.messageId === 'string') sentBodies.set(body.messageId, body)
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const agents = createSignedInExternalAgents({
      tables,
      cloud: () => cloud,
      secrets,
      fetchImpl,
    })
    cleanups.push(() => agents.stop())

    for (let index = 0; index < total; index += 1) {
      const link = links[index % agentCount]!
      agents.deliver(
        workspaceId,
        link.agentId,
        `channel-${link.agentId}`,
        `msg-${index}`,
        `Message text ${index}`,
        [{ role: 'person', text: 'Earlier turn' }]
      )
    }
    await agents.tick()
    while (store.signedIn.openExternalDeliveries().some((entry) => entry.state === 'queued'))
      await agents.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(deliveryLookups).toBeLessThanOrEqual(total * 4)
    expect(linkLookups).toBeLessThanOrEqual(total * 5)
    expect(sentBodies.size).toBe(total)
    for (let index = 0; index < total; index += 1) {
      const body = sentBodies.get(`msg-${index}`)
      expect(body).toMatchObject({
        text: `Message text ${index}`,
        kind: 'message',
        recentHistory: [{ role: 'person', text: 'Earlier turn' }],
      })
    }
    for (const link of links) {
      expect(
        agents
          .deliveries(workspaceId, `channel-${link.agentId}`, 100)
          .every((delivery) => delivery.state === 'sent')
      ).toBe(true)
    }
  })

  test('a group text shared by two agents stays readable after the first delivery is pruned', async () => {
    const { store, secrets, links } = setupLinks(2)
    const cloud: ExternalAgentCloud = async (method, path) => {
      if (method === 'GET' && path.endsWith('/replies'))
        return { status: 200, body: { replies: [] } }
      if (method === 'POST' && path.endsWith('/deliveries')) {
        return { status: 200, body: { delivery: { state: 'queued' } } }
      }
      if (method === 'POST' && path.includes('/deliveries/')) return { status: 200, body: {} }
      return { status: 404, body: {} }
    }
    const sentBodies: Record<string, unknown>[] = []
    const fetchImpl = (async (_url: string | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const agents = createSignedInExternalAgents({
      tables: store.signedIn,
      cloud: () => cloud,
      secrets,
      fetchImpl,
    })
    cleanups.push(() => agents.stop())
    const group = {
      title: 'Launch',
      participants: ['Octy', 'Research Bot', 'Planner'],
      addressed: ['Research Bot', 'Planner'],
    }
    for (const link of links) {
      agents.deliverToGroup(
        workspaceId,
        link.agentId,
        'group-1',
        'group-msg',
        'Do you agree?',
        [{ role: 'agent', text: 'Looks good', author: 'Octy' }],
        group
      )
    }
    await agents.tick()
    while (store.signedIn.openExternalDeliveries().some((entry) => entry.state === 'queued'))
      await agents.tick()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(sentBodies).toHaveLength(2)
    for (const body of sentBodies) {
      expect(body).toMatchObject({
        text: 'Do you agree?',
        group,
        recentHistory: [{ role: 'agent', text: 'Looks good', author: 'Octy' }],
      })
    }
    expect(sentBodies[0]!.conversationRef).not.toBe(sentBodies[1]!.conversationRef)
    for (const link of links) {
      const deliveries: readonly StoredExternalDelivery[] =
        store.signedIn.channelExternalDeliveries('group-1', 50)
      expect(deliveries.filter((delivery) => delivery.agentId === link.agentId)).toMatchObject([
        { state: 'sent' },
      ])
    }
  })
})

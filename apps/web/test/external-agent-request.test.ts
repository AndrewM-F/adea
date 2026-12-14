// #387: the relay routes and the MCP `reply` tool, against an in-memory store. The relay keeps a
// token and a claim only as hashes, and a reply only sealed to the person's device.
import { expect, test } from 'bun:test'
import {
  newExternalAgentClaim,
  newExternalAgentRecipientKeyPair,
  openExternalAgentReply,
  sha256Hex,
} from '@adea-ai/api-client/external-agents'
import type {
  ExternalAgentConnectionRecord,
  ExternalAgentDeliveryRecord,
  ExternalAgentReplyRecord,
} from '@adea-ai/db'

import {
  externalAgentAcknowledgeResponse,
  externalAgentCreateResponse,
  externalAgentDeliveryResponse,
  externalAgentDeliverySettleResponse,
  externalAgentMcpResponse,
  externalAgentRepliesResponse,
  externalAgentRevokeResponse,
  type ExternalAgentStore,
} from '../src/server/external-agent-request'
import type { WorkspacePrincipalResolution } from '../src/server/workspace-principal'

const owner: WorkspacePrincipalResolution = {
  clearTemporaryCredential: false,
  principal: { kind: 'user', userId: 'u-owner' },
  sessionRotated: false,
  temporary: false,
}
const stranger: WorkspacePrincipalResolution = {
  ...owner,
  principal: { kind: 'user', userId: 'u-stranger' },
}
const conv = `conv_${'a'.repeat(64)}`

function memoryStore() {
  let next = 0
  const id = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  const links: (ExternalAgentConnectionRecord & { userId: string; tokenDigest: string })[] = []
  const deliveries: (ExternalAgentDeliveryRecord & { claimDigest: string })[] = []
  const replies: (ExternalAgentReplyRecord & { connectionId: string })[] = []
  const owned = (userId: string, linkId: string) =>
    links.find((link) => link.id === linkId && link.userId === userId)
  const store: ExternalAgentStore = {
    async create(principal, input) {
      const row = {
        id: id(),
        userId: principal.userId,
        provider: input.provider,
        state: 'pending' as const,
        label: input.label,
        recipientKey: input.recipientKey,
        tokenDigest: input.tokenDigest,
        createdAt: new Date(),
        readyAt: null,
        revokedAt: null,
      }
      links.push(row)
      return row
    },
    async list(principal) {
      return links.filter((link) => link.userId === principal.userId)
    },
    async revoke(principal, linkId) {
      const link = owned(principal.userId, linkId)
      if (!link) return undefined
      Object.assign(link, { state: 'revoked', revokedAt: new Date() })
      for (const delivery of deliveries)
        if (delivery.connectionId === linkId && ['queued', 'sent'].includes(delivery.state))
          Object.assign(delivery, { state: 'cancelled' })
      return link
    },
    async record(principal, linkId, input) {
      const link = owned(principal.userId, linkId)
      if (!link || link.state === 'revoked') return undefined
      const found = deliveries.find(
        (delivery) => delivery.connectionId === linkId && delivery.deliveryKey === input.deliveryKey
      )
      if (found) {
        if (found.claimDigest !== input.claimDigest) {
          const error = new Error('conflict')
          error.name = 'ExternalAgentDeliveryConflictError'
          throw error
        }
        return found
      }
      const row = {
        id: id(),
        connectionId: linkId,
        state: 'queued' as const,
        failureCode: null,
        ...input,
      }
      deliveries.push(row)
      return row
    },
    async settle(principal, linkId, key, outcome) {
      if (!owned(principal.userId, linkId)) return undefined
      const delivery = deliveries.find(
        (row) => row.connectionId === linkId && row.deliveryKey === key
      )
      if (delivery && ['queued', 'sent'].includes(delivery.state))
        Object.assign(delivery, {
          state: outcome.state,
          failureCode: outcome.state === 'failed' ? outcome.failureCode : null,
        })
      return delivery
    },
    async replies(principal, linkId) {
      if (!owned(principal.userId, linkId)) return undefined
      return replies.filter((reply) => reply.connectionId === linkId)
    },
    async acknowledge(principal, linkId, ids) {
      if (!owned(principal.userId, linkId)) return undefined
      const before = replies.length
      for (const replyId of ids) {
        const index = replies.findIndex(
          (reply) => reply.id === replyId && reply.connectionId === linkId
        )
        if (index >= 0) replies.splice(index, 1)
      }
      return before - replies.length
    },
    async connection(tokenDigest) {
      return links.find((link) => link.tokenDigest === tokenDigest)
    },
    async target({ tokenDigest, claimDigest, now }) {
      const link = links.find((row) => row.tokenDigest === tokenDigest)
      if (!link) return { refused: 'connection_unknown' }
      if (link.state === 'revoked') return { refused: 'connection_revoked' }
      const delivery = deliveries.find(
        (row) => row.claimDigest === claimDigest && row.connectionId === link.id
      )
      if (!delivery) return { refused: 'claim_unknown' }
      if (delivery.state === 'cancelled') return { refused: 'delivery_cancelled' }
      if (delivery.claimExpiresAt <= now) return { refused: 'claim_expired' }
      return {
        connectionId: link.id,
        deliveryId: delivery.id,
        deliveryKey: delivery.deliveryKey,
        purpose: delivery.purpose,
        recipientKey: link.recipientKey,
        late: delivery.answerDueAt < now,
      }
    },
    async store(target, input) {
      if (
        replies.some(
          (reply) => reply.connectionId === target.connectionId && reply.replyId === input.replyId
        )
      )
        return 'duplicate'
      const delivery = deliveries.find((row) => row.id === target.deliveryId)!
      replies.push({
        id: id(),
        connectionId: target.connectionId,
        deliveryKey: delivery.deliveryKey,
        purpose: delivery.purpose,
        conversationRef: delivery.conversationRef,
        replyId: input.replyId,
        sealed: input.sealed,
        late: target.late,
        createdAt: new Date(),
      })
      Object.assign(delivery, { state: 'answered' })
      if (target.purpose === 'ping') {
        const link = links.find((row) => row.id === target.connectionId)!
        if (link.state === 'pending') Object.assign(link, { state: 'ready', readyAt: new Date() })
      }
      return 'stored'
    },
  }
  return { store, links, deliveries, replies }
}

const json = (path: string, body: unknown) =>
  new Request(`https://adea.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

const mcp = (token: string | null, body: unknown) =>
  new Request('https://adea.test/api/mcp/external-agents', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })

async function connect(memory: ReturnType<typeof memoryStore>) {
  const device = await newExternalAgentRecipientKeyPair()
  const created = await externalAgentCreateResponse(
    json('/api/v1/account/external-agents', {
      provider: 'grok_bot',
      label: 'Research Bot',
      recipientKey: device.publicKey,
    }),
    memory.store,
    owner
  )
  expect(created.status).toBe(201)
  const body = (await created.json()) as {
    connection: { id: string }
    token: string
    mcpUrl: string
  }
  return { device, ...body }
}

async function deliver(
  memory: ReturnType<typeof memoryStore>,
  linkId: string,
  deliveryKey: string,
  purpose: 'ping' | 'message' = 'message'
) {
  const claim = newExternalAgentClaim()
  const recorded = await externalAgentDeliveryResponse(
    json(`/api/v1/account/external-agents/${linkId}/deliveries`, {
      deliveryKey,
      purpose,
      conversationRef: conv,
      claimDigest: await sha256Hex(claim),
      answerWithinSeconds: 600,
    }),
    memory.store,
    owner,
    linkId
  )
  expect(recorded.status).toBe(200)
  return claim
}

test('a link answers its connector token once and keeps only its hash', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  expect(link.token).toMatch(/^xat_[A-Za-z0-9_-]{43}$/)
  expect(link.mcpUrl).toBe('https://adea.test/api/mcp/external-agents')
  expect(memory.links[0]!.tokenDigest).toBe(await sha256Hex(link.token))
  expect(JSON.stringify(memory.links)).not.toContain(link.token)
  // Anything outside the contract is refused unwritten.
  for (const body of [
    { provider: 'muse', label: 'x', recipientKey: link.device.publicKey },
    { provider: 'grok_bot', label: ' ', recipientKey: link.device.publicKey },
    { provider: 'grok_bot', label: 'x', recipientKey: 'short' },
    { provider: 'grok_bot', label: 'x', recipientKey: link.device.publicKey, token: 'mine' },
  ]) {
    const refused = await externalAgentCreateResponse(json('/x', body), memory.store, owner)
    expect(refused.status).toBe(400)
  }
  expect(memory.links).toHaveLength(1)
})

test('the MCP endpoint needs the connector token and offers one reply tool', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const anonymous = await externalAgentMcpResponse(
    mcp(null, { jsonrpc: '2.0', id: 1, method: 'initialize' }),
    memory.store
  )
  expect(anonymous.status).toBe(401)
  expect(anonymous.headers.get('www-authenticate')).toContain('Bearer')
  const wrong = await externalAgentMcpResponse(
    mcp(`xat_${'A'.repeat(43)}`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    memory.store
  )
  expect(wrong.status).toBe(401)
  const init = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    }),
    memory.store
  )
  const initialized = (await init.json()) as { result: Record<string, unknown> }
  expect(initialized.result).toMatchObject({
    protocolVersion: '2025-03-26',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'adea' },
  })
  const notified = await externalAgentMcpResponse(
    mcp(link.token, { jsonrpc: '2.0', method: 'notifications/initialized' }),
    memory.store
  )
  expect(notified.status).toBe(202)
  const listed = (await (
    await externalAgentMcpResponse(
      mcp(link.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      memory.store
    )
  ).json()) as { result: { tools: { name: string; inputSchema: { required: string[] } }[] } }
  expect(listed.result.tools.map((tool) => tool.name)).toEqual(['reply'])
  expect(listed.result.tools[0]!.inputSchema.required).toEqual(['claim', 'text', 'reply_id'])
})

test('a reply with its claim is sealed to the device, deduped, and makes a ping ready', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const claim = await deliver(memory, link.connection.id, 'ping-1', 'ping')
  const call = (args: Record<string, unknown>, id = 3) =>
    externalAgentMcpResponse(
      mcp(link.token, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'reply', arguments: args },
      }),
      memory.store,
      () => new Date()
    ).then(
      (response) =>
        response.json() as Promise<{
          result: { isError?: boolean; structuredContent: Record<string, unknown> }
        }>
    )

  const answered = await call({ claim, text: 'Ready when you are.', reply_id: 'r-1' })
  expect(answered.result.isError).toBeUndefined()
  expect(answered.result.structuredContent).toEqual({ outcome: 'delivered', late: false })
  expect(
    (await call({ claim, text: 'Ready when you are.', reply_id: 'r-1' })).result.structuredContent
  ).toEqual({
    outcome: 'already_delivered',
    late: false,
  })
  expect(memory.links[0]!.state).toBe('ready')
  // Nothing readable is kept: the reply is sealed to the device and opens there.
  expect(JSON.stringify(memory.replies)).not.toContain('Ready when you are')
  const listed = await externalAgentRepliesResponse(
    new Request('https://adea.test/x'),
    memory.store,
    owner,
    link.connection.id
  )
  const { replies } = (await listed.json()) as {
    replies: {
      id: string
      deliveryKey: string
      replyId: string
      sealed: { enc: string; ciphertext: string }
    }[]
  }
  expect(replies).toHaveLength(1)
  const opened = await openExternalAgentReply({
    privateKey: link.device.privateKey,
    connectionId: link.connection.id,
    reply: replies[0]!,
  })
  expect(opened.text).toBe('Ready when you are.')
  // Only the owner reads or clears them.
  expect(
    (
      await externalAgentRepliesResponse(
        new Request('https://adea.test/x'),
        memory.store,
        stranger,
        link.connection.id
      )
    ).status
  ).toBe(404)
  const ack = await externalAgentAcknowledgeResponse(
    json('/ack', { replyIds: [replies[0]!.id] }),
    memory.store,
    owner,
    link.connection.id
  )
  expect(await ack.json()).toEqual({ removed: 1 })
  expect(memory.replies).toHaveLength(0)

  // A claim this link never handed out, a bad id or empty text is refused with a reason.
  expect(
    (await call({ claim: `xac_${'B'.repeat(43)}`, text: 'hi', reply_id: 'r-2' })).result
      .structuredContent
  ).toEqual({
    refused: 'claim_unknown',
  })
  expect((await call({ claim, text: '  ', reply_id: 'r-3' })).result.structuredContent).toEqual({
    refused: 'text_invalid',
  })
  expect((await call({ claim, text: 'hi', reply_id: 'bad id!' })).result.structuredContent).toEqual(
    {
      refused: 'reply_id_invalid',
    }
  )
})

test('a claim from another link never matches, and a revoked link refuses its replies', async () => {
  const memory = memoryStore()
  const first = await connect(memory)
  const second = await connect(memory)
  const claim = await deliver(memory, first.connection.id, 'm-1')
  const crossed = await externalAgentMcpResponse(
    mcp(second.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'reply', arguments: { claim, text: 'hi', reply_id: 'x' } },
    }),
    memory.store
  )
  expect(
    ((await crossed.json()) as { result: { structuredContent: unknown } }).result.structuredContent
  ).toEqual({
    refused: 'claim_unknown',
  })
  // The same delivery key with another claim is refused; a stranger cannot record or revoke.
  const conflict = await externalAgentDeliveryResponse(
    json('/d', {
      deliveryKey: 'm-1',
      purpose: 'message',
      conversationRef: conv,
      claimDigest: await sha256Hex(newExternalAgentClaim()),
      answerWithinSeconds: 60,
    }),
    memory.store,
    owner,
    first.connection.id
  )
  expect(conflict.status).toBe(409)
  expect(
    (
      await externalAgentRevokeResponse(
        new Request('https://adea.test/x', { method: 'DELETE' }),
        memory.store,
        stranger,
        first.connection.id
      )
    ).status
  ).toBe(404)
  const sent = await externalAgentDeliverySettleResponse(
    json('/s', { state: 'sent' }),
    memory.store,
    owner,
    first.connection.id,
    'm-1'
  )
  expect(((await sent.json()) as { delivery: { state: string } }).delivery.state).toBe('sent')

  await externalAgentRevokeResponse(
    new Request('https://adea.test/x', { method: 'DELETE' }),
    memory.store,
    owner,
    first.connection.id
  )
  expect(memory.deliveries[0]!.state).toBe('cancelled')
  const afterRevoke = await externalAgentMcpResponse(
    mcp(first.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'reply', arguments: { claim, text: 'hi', reply_id: 'y' } },
    }),
    memory.store
  )
  expect(
    ((await afterRevoke.json()) as { result: { structuredContent: unknown } }).result
      .structuredContent
  ).toEqual({
    refused: 'connection_revoked',
  })
})

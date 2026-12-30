// #387: the relay routes and the MCP `reply` tool, against an in-memory store. The relay keeps a
// token and a claim only as hashes, and a reply only sealed to the person's device.
import { expect, test } from 'bun:test'
import {
  EXTERNAL_AGENT_EVENT_NAME,
  newExternalAgentClaim,
  newExternalAgentRecipientKeyPair,
  openExternalAgentReply,
  openExternalAgentStatus,
  openExternalAgentSubscription,
  sha256Hex,
  standardWebhookSignature,
} from '@adea-ai/api-client/external-agents'
import type {
  ExternalAgentConnectionRecord,
  ExternalAgentDeliveryRecord,
  ExternalAgentReplyRecord,
  ExternalAgentSubscriptionRecord,
} from '@adea-ai/db'

import {
  externalAgentAuthorizeResponse,
  type ExternalAgentOAuthStore,
  externalAgentRegisterResponse,
  externalAgentTokenResponse,
  externalAgentWellKnownResponse,
} from '../src/server/external-agent-oauth'
import {
  externalAgentAcknowledgeResponse,
  externalAgentCreateResponse,
  externalAgentDeliveryResponse,
  externalAgentDeliverySettleResponse,
  externalAgentMcpResponse,
  externalAgentRenewTokenResponse,
  externalAgentRepliesResponse,
  externalAgentRevokeResponse,
  type ExternalAgentStore,
  externalAgentSubscriptionsResponse,
  isPublicCallbackUrl,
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
  const subscriptions: (ExternalAgentSubscriptionRecord & {
    connectionId: string
    callbackDigest: string
    verifiedAt: Date
  })[] = []
  const accessTokens = new Map<string, { connectionId: string; expiresAt: Date }>()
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
    async renewToken(principal, linkId, tokenDigest) {
      const link = owned(principal.userId, linkId)
      if (!link || link.state === 'revoked') return undefined
      Object.assign(link, { tokenDigest, state: 'pending', readyAt: null })
      return link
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
    async subscriptions(principal, linkId, now) {
      if (!owned(principal.userId, linkId)) return undefined
      return subscriptions.filter((row) => row.connectionId === linkId && row.refreshBefore > now)
    },
    async link(digest, now) {
      const direct = links.find((link) => link.tokenDigest === digest)
      if (direct) return direct
      const granted = accessTokens.get(digest)
      if (!granted || granted.expiresAt <= now) return undefined
      return links.find((link) => link.id === granted.connectionId)
    },
    async callbackVerified({ connectionId, callbackDigest, since }) {
      return subscriptions.some(
        (row) =>
          row.connectionId === connectionId &&
          row.callbackDigest === callbackDigest &&
          row.verifiedAt > since
      )
    },
    async saveSubscription(input) {
      const found = subscriptions.find((row) => row.id === input.id)
      const row = {
        ...input,
        verifiedAt:
          found && found.verifiedAt > input.verifiedAt ? found.verifiedAt : input.verifiedAt,
        updatedAt: new Date(),
      }
      if (found) Object.assign(found, row)
      else subscriptions.push(row)
      return row
    },
    async deleteSubscription({ connectionId, id: subscriptionId }) {
      const index = subscriptions.findIndex(
        (row) => row.id === subscriptionId && row.connectionId === connectionId
      )
      if (index >= 0) subscriptions.splice(index, 1)
    },
    async target({ connectionId, claimDigest, now }) {
      const link = links.find((row) => row.id === connectionId)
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
    async receipts(connectionId: string, ids: readonly string[]) {
      return ids.map((replyId) => {
        const row = replies.find(
          (item) => item.connectionId === connectionId && item.replyId === replyId
        )
        return {
          id: replyId,
          state: !row
            ? ('unknown' as const)
            : row.sealed
              ? ('waiting' as const)
              : ('delivered' as const),
        }
      })
    },
    async storePost(input) {
      const link = links.find((item) => item.id === input.connectionId)
      if (!link) return { refused: 'connection_unknown' }
      if (link.state === 'revoked') return { refused: 'connection_revoked' }
      const existing = replies.find(
        (item) => item.connectionId === input.connectionId && item.replyId === input.replyId
      )
      if (existing)
        return existing.deliveryKey === 'link:post' ? 'duplicate' : { refused: 'reply_id_conflict' }
      replies.push({
        id: `rpl_${replies.length + 1}`,
        connectionId: input.connectionId,
        deliveryKey: 'link:post',
        purpose: 'message',
        conversationRef: `conv_${'0'.repeat(64)}`,
        replyId: input.replyId,
        sealed: input.sealed,
        late: false,
        createdAt: new Date(),
      })
      return 'stored'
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
  return { store, links, deliveries, replies, subscriptions, accessTokens }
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

async function connect(
  memory: ReturnType<typeof memoryStore>,
  provider: 'grok_bot' | 'openai_dot' = 'grok_bot'
) {
  const device = await newExternalAgentRecipientKeyPair()
  const created = await externalAgentCreateResponse(
    json('/api/v1/account/external-agents', {
      provider,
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
  expect(listed.result.tools.map((tool) => tool.name)).toEqual([
    'reply',
    'post',
    'status',
    'receipts',
  ])
  expect(listed.result.tools[0]!.inputSchema.required).toEqual(['claim', 'text', 'reply_id'])
  expect(listed.result.tools[1]!.inputSchema.required).toEqual(['role', 'text', 'message_id'])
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

test('a new key takes the place of the old one, for the link’s owner only', async () => {
  const memory = memoryStore()
  const made = await connect(memory)
  const renew = (by: WorkspacePrincipalResolution, id = made.connection.id) =>
    externalAgentRenewTokenResponse(json('/token', {}), memory.store, by, id)
  expect((await renew(stranger)).status).toBe(404)
  expect((await renew(owner, 'not-a-link')).status).toBe(404)
  const response = await renew(owner)
  expect(response.status).toBe(200)
  const renewed = (await response.json()) as typeof made
  expect(renewed).toMatchObject({
    connection: { id: made.connection.id, state: 'pending' },
    mcpUrl: made.mcpUrl,
  })
  expect(renewed.token).toMatch(/^xat_/)
  expect(renewed.token).not.toBe(made.token)
  const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  expect((await externalAgentMcpResponse(mcp(made.token, listTools), memory.store)).status).toBe(
    401
  )
  expect((await externalAgentMcpResponse(mcp(renewed.token, listTools), memory.store)).status).toBe(
    200
  )
  await externalAgentRevokeResponse(json('/r', {}), memory.store, owner, made.connection.id)
  expect((await renew(owner)).status).toBe(404)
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

  // The link was live during target lookup but revoked while the reply was being sealed.
  const raced = await externalAgentMcpResponse(
    mcp(first.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'reply', arguments: { claim, text: 'late', reply_id: 'race' } },
    }),
    { ...memory.store, store: async () => ({ refused: 'connection_revoked' }) }
  )
  expect(((await raced.json()) as { result: unknown }).result).toMatchObject({
    isError: true,
    structuredContent: { refused: 'connection_revoked' },
  })
  expect(memory.replies).toHaveLength(0)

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

// ---- OpenAI dots: MCP Events, and OAuth sign-in for connectors -------------------------------

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
const CALLBACK = 'https://chatgpt.com/mcp-events/callback_123'

/** A callback that echoes the challenge, checking the signature like ChatGPT would. */
function echoingCallback(seen: Request[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    seen.push(request.clone())
    const body = (await request.json()) as { type: string; challenge: string }
    const headers = request.headers
    const expected = await standardWebhookSignature({
      secret: SECRET,
      id: headers.get('webhook-id')!,
      timestamp: Number(headers.get('webhook-timestamp')),
      body: JSON.stringify(body),
    })
    if (headers.get('webhook-signature') !== expected) return new Response('bad', { status: 401 })
    return Response.json({ challenge: body.challenge })
  }) as typeof fetch
}

const subscribeBody = (url = CALLBACK, extra: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 7,
  method: 'events/subscribe',
  params: {
    name: EXTERNAL_AGENT_EVENT_NAME,
    arguments: {},
    delivery: { mode: 'webhook', url, secret: SECRET },
    cursor: null,
    ...extra,
  },
})

const MODERN_VERSION = '2026-07-28'
const modernRequest = (
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {}
) => {
  const request = mcp(token, {
    jsonrpc: '2.0',
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  })
  request.headers.set('MCP-Protocol-Version', MODERN_VERSION)
  request.headers.set('Mcp-Method', method)
  if (method === 'tools/call' && typeof params.name === 'string')
    request.headers.set('Mcp-Name', params.name)
  for (const [name, value] of Object.entries(headers)) request.headers.set(name, value)
  return request
}

test('MCP 2.0 discovery exposes the authenticated dot event and reply without a handshake', async () => {
  const memory = memoryStore()
  const dot = await connect(memory, 'openai_dot')
  const grok = await connect(memory, 'grok_bot')
  const call = async (token: string | null, method: string, params: Record<string, unknown> = {}) =>
    externalAgentMcpResponse(modernRequest(token, method, params), memory.store)
  expect((await call(null, 'server/discover')).status).toBe(401)
  const discovery = await (await call(dot.token, 'server/discover')).json()
  expect(discovery).toMatchObject({
    result: {
      resultType: 'complete',
      supportedVersions: expect.arrayContaining([MODERN_VERSION]),
      capabilities: { tools: {}, events: {} },
      ttlMs: 0,
      cacheScope: 'private',
    },
  })
  const probe = await externalAgentMcpResponse(
    mcp(dot.token, { jsonrpc: '2.0', id: 1, method: 'server/discover' }),
    memory.store
  )
  expect(await probe.json()).toMatchObject({
    result: { resultType: 'complete', capabilities: { events: {} } },
  })
  const otherDiscovery = await (await call(grok.token, 'server/discover')).json()
  expect(otherDiscovery.result.capabilities.events).toBeUndefined()
  const events = await (await call(dot.token, 'events/list')).json()
  expect(events.result).toMatchObject({
    resultType: 'complete',
    events: [{ name: EXTERNAL_AGENT_EVENT_NAME, delivery: ['webhook'] }],
  })
  const tools = await (await call(dot.token, 'tools/list')).json()
  expect(tools.result).toMatchObject({
    resultType: 'complete',
    ttlMs: 0,
    cacheScope: 'private',
    tools: [{ name: 'reply' }, { name: 'post' }, { name: 'status' }, { name: 'receipts' }],
  })
})

test('MCP 2.0 subscribes, answers a claim and unsubscribes with the existing authorization', async () => {
  const memory = memoryStore()
  const dot = await connect(memory, 'openai_dot')
  const other = await connect(memory, 'openai_dot')
  const seen: Request[] = []
  const at = new Date('2026-12-14T15:00:00Z')
  const call = async (token: string, method: string, params: Record<string, unknown>) =>
    (
      await externalAgentMcpResponse(
        modernRequest(token, method, params),
        memory.store,
        () => at,
        echoingCallback(seen)
      )
    ).json()
  const subscribed = await call(dot.token, 'events/subscribe', subscribeBody().params)
  expect(subscribed.result).toMatchObject({
    resultType: 'complete',
    cursor: null,
    truncated: false,
  })
  expect(seen).toHaveLength(1)
  const claim = await deliver(memory, dot.connection.id, 'modern-event-1', 'message')
  const args = { name: 'reply', arguments: { claim, text: 'Hello', reply_id: 'modern-reply' } }
  const crossed = await call(other.token, 'tools/call', args)
  expect(crossed.result).toMatchObject({ resultType: 'complete', isError: true })
  const reply = await call(dot.token, 'tools/call', args)
  expect(reply.result).toMatchObject({
    resultType: 'complete',
    structuredContent: { outcome: 'delivered' },
  })
  expect((await call(dot.token, 'tools/call', args)).result).toMatchObject({
    resultType: 'complete',
    structuredContent: { outcome: 'already_delivered' },
  })
  const deleted = await call(dot.token, 'events/unsubscribe', {
    name: EXTERNAL_AGENT_EVENT_NAME,
    arguments: {},
    delivery: { mode: 'webhook', url: CALLBACK },
  })
  expect(deleted.result).toMatchObject({ resultType: 'complete' })
  expect(memory.subscriptions).toHaveLength(0)
})

test('MCP 2.0 rejects a mismatched method or tool header before any write', async () => {
  const memory = memoryStore()
  const dot = await connect(memory, 'openai_dot')
  const seen: Request[] = []
  const request = modernRequest(dot.token, 'events/subscribe', subscribeBody().params, {
    'Mcp-Method': 'tools/list',
  })
  const response = await externalAgentMcpResponse(
    request,
    memory.store,
    () => new Date(),
    echoingCallback(seen)
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: { code: -32020 } })
  expect(memory.subscriptions).toHaveLength(0)
  expect(seen).toHaveLength(0)
  const mismatchedTool = await externalAgentMcpResponse(
    modernRequest(
      dot.token,
      'tools/call',
      { name: 'reply', arguments: {} },
      { 'Mcp-Name': 'other' }
    ),
    memory.store
  )
  expect(mismatchedTool.status).toBe(400)
  expect(await mismatchedTool.json()).toMatchObject({ error: { code: -32020 } })
})

test('a dot subscribes after its callback echoes a signed challenge; only the device can open it', async () => {
  const memory = memoryStore()
  const link = await connect(memory, 'openai_dot')
  const init = (await (
    await externalAgentMcpResponse(
      mcp(link.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      memory.store
    )
  ).json()) as { result: { capabilities: Record<string, unknown> } }
  expect(init.result.capabilities.events).toEqual({})
  const listed = (await (
    await externalAgentMcpResponse(
      mcp(link.token, { jsonrpc: '2.0', id: 2, method: 'events/list' }),
      memory.store
    )
  ).json()) as { result: { events: { name: string; delivery: string[] }[] } }
  expect(listed.result.events.map((event) => event.name)).toEqual([EXTERNAL_AGENT_EVENT_NAME])

  const seen: Request[] = []
  const at = new Date('2026-12-14T15:00:00Z')
  const subscribed = (await (
    await externalAgentMcpResponse(
      mcp(link.token, subscribeBody()),
      memory.store,
      () => at,
      echoingCallback(seen)
    )
  ).json()) as { result: { id: string; refreshBefore: string; truncated: boolean } }
  expect(subscribed.result.id).toMatch(/^sub_[a-f0-9]{40}$/)
  expect(subscribed.result.truncated).toBe(false)
  expect(new Date(subscribed.result.refreshBefore).getTime()).toBe(
    at.getTime() + 7 * 24 * 60 * 60 * 1000
  )
  expect(seen).toHaveLength(1)
  expect(seen[0]!.headers.get('x-mcp-subscription-id')).toBe(subscribed.result.id)
  // The relay keeps only the seal and the callback's hash: never the URL or the secret.
  expect(JSON.stringify(memory.subscriptions)).not.toContain('chatgpt.com')
  expect(JSON.stringify(memory.subscriptions)).not.toContain(SECRET.slice(6))

  const forDevice = await externalAgentSubscriptionsResponse(
    new Request('https://adea.test/x'),
    memory.store,
    owner,
    link.connection.id,
    at
  )
  const { subscriptions } = (await forDevice.json()) as {
    subscriptions: { id: string; sealed: { enc: string; ciphertext: string } }[]
  }
  expect(subscriptions).toHaveLength(1)
  expect(
    await openExternalAgentSubscription({
      privateKey: link.device.privateKey,
      connectionId: link.connection.id,
      subscription: subscriptions[0]!,
    })
  ).toMatchObject({ url: CALLBACK, secret: SECRET, eventName: EXTERNAL_AGENT_EVENT_NAME })
  const strangers = await externalAgentSubscriptionsResponse(
    new Request('https://adea.test/x'),
    memory.store,
    stranger,
    link.connection.id,
    at
  )
  expect(strangers.status).toBe(404)

  // A refresh is the same subscription, and a callback checked recently is not challenged again.
  const refreshed = (await (
    await externalAgentMcpResponse(
      mcp(link.token, subscribeBody(CALLBACK, { ttlMs: 3_600_000 })),
      memory.store,
      () => new Date(at.getTime() + 60_000),
      echoingCallback(seen)
    )
  ).json()) as { result: { id: string; refreshBefore: string } }
  expect(refreshed.result.id).toBe(subscribed.result.id)
  expect(seen).toHaveLength(1)
  expect(memory.subscriptions).toHaveLength(1)

  // Unsubscribing ends it.
  await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 9,
      method: 'events/unsubscribe',
      params: {
        name: EXTERNAL_AGENT_EVENT_NAME,
        arguments: {},
        delivery: { mode: 'webhook', url: CALLBACK },
      },
    }),
    memory.store
  )
  expect(memory.subscriptions).toHaveLength(0)
})

test('a subscription is refused for a callback that fails the challenge or is not public', async () => {
  const memory = memoryStore()
  const link = await connect(memory, 'openai_dot')
  const wrongEcho = (async () => Response.json({ challenge: 'not-it' })) as unknown as typeof fetch
  const failed = (await (
    await externalAgentMcpResponse(
      mcp(link.token, subscribeBody()),
      memory.store,
      undefined,
      wrongEcho
    )
  ).json()) as { error: { code: number; data: { reason: string } } }
  expect(failed.error.code).toBe(-32015)
  expect(failed.error.data.reason).toBe('challenge_failed')
  const redirected = (async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://x.test' },
    })) as unknown as typeof fetch
  const moved = (await (
    await externalAgentMcpResponse(
      mcp(link.token, subscribeBody()),
      memory.store,
      undefined,
      redirected
    )
  ).json()) as { error: { code: number } }
  expect(moved.error.code).toBe(-32015)
  // An answer longer than a challenge needs is cut off, not read to its end.
  let sent = 0
  const endless = (async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          sent += 1
          if (sent > 64) controller.close()
          else controller.enqueue(new Uint8Array(1024))
        },
      })
    )) as unknown as typeof fetch
  const long = (await (
    await externalAgentMcpResponse(
      mcp(link.token, subscribeBody()),
      memory.store,
      undefined,
      endless
    )
  ).json()) as { error: { data: { reason: string } } }
  expect(long.error.data.reason).toBe('challenge_failed')
  expect(sent).toBeLessThan(10)
  let called = 0
  const counting = (async () => {
    called += 1
    return Response.json({})
  }) as unknown as typeof fetch
  for (const url of [
    'http://chatgpt.com/cb',
    'https://localhost/cb',
    'https://127.0.0.1/cb',
    'https://10.0.0.8/cb',
    'https://192.168.1.2/cb',
    'https://169.254.169.254/latest',
    'https://[::1]/cb',
    'https://user:pw@chatgpt.com/cb',
  ]) {
    const refused = (await (
      await externalAgentMcpResponse(
        mcp(link.token, subscribeBody(url)),
        memory.store,
        undefined,
        counting
      )
    ).json()) as { error: { code: number } }
    expect(refused.error.code).toBe(-32602)
  }
  expect(called).toBe(0)
  expect(isPublicCallbackUrl(CALLBACK)).toBe(true)
  // A Grok link has no events.
  const grok = await connect(memory, 'grok_bot')
  const grokRefused = (await (
    await externalAgentMcpResponse(
      mcp(grok.token, subscribeBody()),
      memory.store,
      undefined,
      counting
    )
  ).json()) as { error: { code: number } }
  expect(grokRefused.error.code).toBe(-32602)
  expect(memory.subscriptions).toHaveLength(0)
})

test('a subscription past the link’s limit is refused with a clear error', async () => {
  const memory = memoryStore()
  const link = await connect(memory, 'openai_dot')
  const echo = (async (_url: string, init: RequestInit) =>
    Response.json({
      challenge: (JSON.parse(String(init.body)) as { challenge: string }).challenge,
    })) as unknown as typeof fetch
  const full = {
    ...memory.store,
    saveSubscription: async () => {
      throw Object.assign(new Error('full'), { name: 'ExternalAgentSubscriptionLimitError' })
    },
  }
  const response = await externalAgentMcpResponse(
    mcp(link.token, subscribeBody()),
    full,
    undefined,
    echo
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    jsonrpc: '2.0',
    id: 7,
    error: {
      code: -32000,
      message: 'Too many live subscriptions; unsubscribe one or let one expire first',
    },
  })
})

test('a reply past its claim’s limit is refused as the tool’s answer', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const claim = await deliver(memory, link.connection.id, 'delivery-1')
  const response = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'reply', arguments: { claim, text: 'Again', reply_id: 'r-51' } },
    }),
    { ...memory.store, store: async () => ({ refused: 'reply_limit' as const }) }
  )
  const { result } = (await response.json()) as { result: Record<string, unknown> }
  expect(result).toEqual({
    content: [
      { type: 'text', text: 'That message already has as many replies as ADEA takes for one.' },
    ],
    isError: true,
    structuredContent: { refused: 'reply_limit' },
  })
})

function oauthStore(memory: ReturnType<typeof memoryStore>) {
  const clients = new Map<
    string,
    { clientId: string; clientName: string; redirectUris: string[] }
  >()
  const codes = new Map<
    string,
    {
      connectionId: string
      clientId: string
      redirectUri: string
      codeChallenge: string
      expiresAt: Date
      used: boolean
    }
  >()
  const refresh = new Map<string, { connectionId: string; clientId: string; expiresAt: Date }>()
  const store: ExternalAgentOAuthStore = {
    async registerClient(input) {
      if (!clients.has(input.clientId)) clients.set(input.clientId, input)
      return clients.get(input.clientId)!
    },
    async client(clientId) {
      return clients.get(clientId)
    },
    async issueCode(input) {
      const link = memory.links.find((row) => row.tokenDigest === input.connectionTokenDigest)
      if (!link || link.state === 'revoked') return undefined
      codes.set(input.codeDigest, { ...input, connectionId: link.id, used: false })
      return { connectionId: link.id, label: link.label }
    },
    async redeemCode({ codeDigest, clientId, now }) {
      const code = codes.get(codeDigest)
      if (!code || code.used || code.clientId !== clientId || code.expiresAt <= now)
        return undefined
      code.used = true
      return code
    },
    async issueTokens(input) {
      memory.accessTokens.set(input.accessDigest, {
        connectionId: input.connectionId,
        expiresAt: input.accessExpiresAt,
      })
      refresh.set(input.refreshDigest, {
        connectionId: input.connectionId,
        clientId: input.clientId,
        expiresAt: input.refreshExpiresAt,
      })
    },
    async rotate({ refreshDigest, clientId, now, next }) {
      const spent = refresh.get(refreshDigest)
      refresh.delete(refreshDigest)
      if (!spent || spent.clientId !== clientId || spent.expiresAt <= now) return undefined
      await store.issueTokens({ connectionId: spent.connectionId, clientId, ...next })
      return { connectionId: spent.connectionId }
    },
  }
  return store
}

/** The buttons of the key's own form, in order: the browser presses the first for Enter. */
const ownButtons = (page: string) =>
  [...page.matchAll(/<button[^>]*>/g)]
    .filter(([tag]) => !tag.includes(' form='))
    .map(([tag]) => /value="(\w+)"/.exec(tag)?.[1])

const form = (path: string, values: Record<string, string>) =>
  new Request(`https://adea.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(values).toString(),
  })

async function pkce() {
  const verifier = 'v'.repeat(20) + crypto.randomUUID().replaceAll('-', '')
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  )
  const challenge = btoa(String.fromCharCode(...digest))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
  return { verifier, challenge }
}

test('a connector signs in with OAuth: discovery, registration, the key page, PKCE and refresh', async () => {
  const memory = memoryStore()
  const link = await connect(memory, 'openai_dot')
  const oauth = oauthStore(memory)

  const unauthorized = await externalAgentMcpResponse(
    mcp(null, { jsonrpc: '2.0', id: 1, method: 'initialize' }),
    memory.store
  )
  expect(unauthorized.headers.get('www-authenticate')).toContain(
    'resource_metadata="https://adea.test/.well-known/oauth-protected-resource/api/mcp/external-agents"'
  )
  const resource = (await externalAgentWellKnownResponse(
    new Request('https://adea.test/.well-known/oauth-protected-resource/api/mcp/external-agents')
  )!.json()) as { resource: string; authorization_servers: string[] }
  expect(resource).toMatchObject({
    resource: 'https://adea.test/api/mcp/external-agents',
    authorization_servers: ['https://adea.test'],
  })
  const server = (await externalAgentWellKnownResponse(
    new Request('https://adea.test/.well-known/oauth-authorization-server')
  )!.json()) as Record<string, unknown>
  expect(server).toMatchObject({
    issuer: 'https://adea.test',
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  })
  expect(
    externalAgentWellKnownResponse(new Request('https://adea.test/.well-known/other'))
  ).toBeNull()

  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect'
  const registered = await externalAgentRegisterResponse(
    json('/api/oauth/external-agents/register', {
      client_name: 'ChatGPT',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    }),
    oauth
  )
  expect(registered.status).toBe(201)
  const { client_id: clientId } = (await registered.json()) as { client_id: string }
  const again = (await (
    await externalAgentRegisterResponse(
      json('/x', { client_name: 'ChatGPT', redirect_uris: [redirectUri] }),
      oauth
    )
  ).json()) as { client_id: string }
  expect(again.client_id).toBe(clientId)
  for (const body of [
    { redirect_uris: ['http://evil.test/cb'] },
    { redirect_uris: [] },
    { redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_basic' },
  ])
    expect((await externalAgentRegisterResponse(json('/x', body), oauth)).status).toBe(400)

  const { verifier, challenge } = await pkce()
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    resource: 'https://adea.test/api/mcp/external-agents',
  })
  const pageResponse = await externalAgentAuthorizeResponse(
    new Request(`https://adea.test/api/oauth/external-agents/authorize?${query}`),
    oauth
  )
  expect(pageResponse.status).toBe(200)
  expect(pageResponse.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  const consent = await pageResponse.text()
  expect(consent).toContain('Connection key')
  // Enter in the key presses its form's first button, which must be Connect; Cancel is another
  // form's, and needs no key.
  expect(ownButtons(consent)).toEqual(['allow'])
  // An unregistered return address is shown, never redirected to.
  const elsewhere = await externalAgentAuthorizeResponse(
    new Request(
      `https://adea.test/api/oauth/external-agents/authorize?${new URLSearchParams({ ...Object.fromEntries(query), redirect_uri: 'https://evil.test/cb' })}`
    ),
    oauth
  )
  expect(elsewhere.status).toBe(400)
  expect(elsewhere.headers.get('location')).toBeNull()

  const wrongKey = await externalAgentAuthorizeResponse(
    form('/api/oauth/external-agents/authorize', {
      ...Object.fromEntries(query),
      decision: 'allow',
      connection_key: `xat_${'B'.repeat(43)}`,
    }),
    oauth
  )
  expect(wrongKey.status).toBe(400)
  expect(await wrongKey.text()).toMatch(
    /<input name="connection_key"[^>]* autofocus aria-invalid="true" aria-describedby="key-error">.*id="key-error">That key does not match/s
  )
  const denied = await externalAgentAuthorizeResponse(
    form('/api/oauth/external-agents/authorize', {
      ...Object.fromEntries(query),
      decision: 'deny',
    }),
    oauth
  )
  expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('access_denied')
  const allowed = await externalAgentAuthorizeResponse(
    form('/api/oauth/external-agents/authorize', {
      ...Object.fromEntries(query),
      decision: 'allow',
      connection_key: link.token,
    }),
    oauth
  )
  expect(allowed.status).toBe(302)
  const back = new URL(allowed.headers.get('location')!)
  expect(back.origin + back.pathname).toBe(redirectUri)
  expect(back.searchParams.get('state')).toBe('st-1')
  const code = back.searchParams.get('code')!

  const tokenRequest = (values: Record<string, string>) =>
    externalAgentTokenResponse(form('/api/oauth/external-agents/token', values), oauth)
  const badVerifier = await tokenRequest({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: 'x'.repeat(50),
  })
  expect(badVerifier.status).toBe(400)
  // A code is good once: the failed try above spent it.
  const { verifier: v2, challenge: c2 } = await pkce()
  const second = await externalAgentAuthorizeResponse(
    form('/api/oauth/external-agents/authorize', {
      ...Object.fromEntries(query),
      code_challenge: c2,
      decision: 'allow',
      connection_key: link.token,
    }),
    oauth
  )
  const code2 = new URL(second.headers.get('location')!).searchParams.get('code')!
  const issued = await tokenRequest({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: code2,
    redirect_uri: redirectUri,
    code_verifier: v2,
    resource: 'https://adea.test/api/mcp/external-agents',
  })
  expect(issued.status).toBe(200)
  const tokens = (await issued.json()) as {
    access_token: string
    refresh_token: string
    token_type: string
  }
  expect(tokens.token_type).toBe('Bearer')
  expect(tokens.access_token).toMatch(/^xoa_/)
  expect(verifier).not.toBe(v2)
  const replay = await tokenRequest({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: code2,
    redirect_uri: redirectUri,
    code_verifier: v2,
  })
  expect(replay.status).toBe(400)

  // The access token opens the MCP endpoint for this link.
  const withAccess = await externalAgentMcpResponse(
    mcp(tokens.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    memory.store
  )
  expect(withAccess.status).toBe(200)
  const refreshed = await tokenRequest({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: tokens.refresh_token,
  })
  expect(refreshed.status).toBe(200)
  const reused = await tokenRequest({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: tokens.refresh_token,
  })
  expect(reused.status).toBe(400)
})

test('reply and post trigger the push nudge on stored entries and skip duplicates', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const nudged: string[] = []
  const nudge = (connectionId: string) => {
    nudged.push(connectionId)
  }

  // Claim-based reply nudges once; duplicate does not nudge again.
  const claim = await deliver(memory, link.connection.id, 'msg-nudge-1', 'message')
  const replyArgs = { claim, text: 'Answered via push', reply_id: 'r-nudge-1' }
  const firstReply = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'reply', arguments: replyArgs },
    }),
    memory.store,
    undefined,
    undefined,
    nudge
  )
  expect(firstReply.status).toBe(200)
  expect(nudged).toEqual([link.connection.id])

  const dupReply = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'reply', arguments: replyArgs },
    }),
    memory.store,
    undefined,
    undefined,
    nudge
  )
  expect(dupReply.status).toBe(200)
  expect(nudged).toEqual([link.connection.id])

  // Link-based post works without any claim for both assistant and mirrored user roles.
  const postUser = (await (
    await externalAgentMcpResponse(
      mcp(link.token, {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'post',
          arguments: { role: 'user', text: 'Typed in Grok Bot', message_id: 'p-user-1' },
        },
      }),
      memory.store,
      undefined,
      undefined,
      nudge
    )
  ).json()) as { result: { structuredContent: { outcome: string; role: string } } }
  expect(postUser.result.structuredContent).toEqual({ outcome: 'posted', role: 'user' })

  const postAssistant = (await (
    await externalAgentMcpResponse(
      mcp(link.token, {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'post',
          arguments: { role: 'assistant', text: 'Proactive update', message_id: 'p-asst-1' },
        },
      }),
      memory.store,
      undefined,
      undefined,
      nudge
    )
  ).json()) as { result: { structuredContent: { outcome: string; role: string } } }
  expect(postAssistant.result.structuredContent).toEqual({ outcome: 'posted', role: 'assistant' })
  expect(nudged).toEqual([link.connection.id, link.connection.id, link.connection.id])

  // Both posts open cleanly with their sealed role intact.
  const listed = (await (
    await externalAgentRepliesResponse(
      new Request('https://adea.test/r'),
      memory.store,
      owner,
      link.connection.id
    )
  ).json()) as {
    replies: { deliveryKey: string; replyId: string; sealed: { enc: string; ciphertext: string } }[]
  }
  const posts = listed.replies.filter((r) => r.deliveryKey === 'link:post')
  expect(posts).toHaveLength(2)
  const openedUser = await openExternalAgentReply({
    privateKey: link.device.privateKey,
    connectionId: link.connection.id,
    reply: posts[0]!,
  })
  const openedAssistant = await openExternalAgentReply({
    privateKey: link.device.privateKey,
    connectionId: link.connection.id,
    reply: posts[1]!,
  })
  expect(openedUser).toMatchObject({ role: 'user', text: 'Typed in Grok Bot', replyId: 'p-user-1' })
  expect(openedAssistant).toMatchObject({
    role: 'assistant',
    text: 'Proactive update',
    replyId: 'p-asst-1',
  })

  // Invalid role is refused without nudging.
  const badRole = (await (
    await externalAgentMcpResponse(
      mcp(link.token, {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'post',
          arguments: { role: 'system', text: 'Nope', message_id: 'p-bad-1' },
        },
      }),
      memory.store,
      undefined,
      undefined,
      nudge
    )
  ).json()) as { result: { isError: boolean; structuredContent: { refused: string } } }
  expect(badRole.result.isError).toBe(true)
  expect(badRole.result.structuredContent.refused).toBe('role_invalid')
  expect(nudged).toHaveLength(3)
})

test('MCP status tool is listed, seals transient working status, and pushes over relay', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const listed = await externalAgentMcpResponse(
    mcp(link.token, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    memory.store
  )
  const tools = ((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools
  expect(tools.map((tool) => tool.name)).toContain('status')

  const pushed: { connectionId: string; frame: string }[] = []
  const res = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'status', arguments: { text: 'Checking CI logs…' } },
    }),
    memory.store,
    () => new Date('2026-12-30T00:00:00.000Z'),
    fetch,
    undefined,
    async (connectionId, frame) => {
      pushed.push({ connectionId, frame })
    }
  )
  const { result } = (await res.json()) as { result: Record<string, unknown> }
  expect(result.isError).toBeUndefined()
  expect(pushed).toHaveLength(1)
  expect(pushed[0]!.connectionId).toBe(link.connection.id)
  const frame = JSON.parse(pushed[0]!.frame) as {
    type: string
    statusId: string
    sealed: { enc: string; ciphertext: string }
    expiresAt: string
  }
  expect(frame.type).toBe('status')
  const opened = await openExternalAgentStatus({
    privateKey: link.device.privateKey,
    connectionId: link.connection.id,
    statusId: frame.statusId,
    sealed: frame.sealed,
  })
  expect(opened.text).toBe('Checking CI logs…')

  const bad = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'status', arguments: { text: '   ' } },
    }),
    memory.store
  )
  expect(((await bad.json()) as { result: { isError: boolean } }).result.isError).toBe(true)
})

test('reply and post seal optional https attachments and reject non-https urls', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const bad = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'post',
        arguments: {
          role: 'assistant',
          text: 'See file',
          message_id: 'att-bad',
          attachments: [{ url: 'http://example.com/file.txt' }],
        },
      },
    }),
    memory.store
  )
  expect(
    ((await bad.json()) as { result: { structuredContent: unknown } }).result.structuredContent
  ).toEqual({
    refused: 'attachments_invalid',
  })

  const ok = await externalAgentMcpResponse(
    mcp(link.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'post',
        arguments: {
          role: 'assistant',
          text: 'Here is the chart',
          message_id: 'att-ok',
          attachments: [
            { url: 'https://example.com/chart.png', name: 'Chart', mimeType: 'image/png' },
          ],
        },
      },
    }),
    memory.store
  )
  expect(((await ok.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined()
  const listed = await externalAgentRepliesResponse(
    json('/r', {}),
    memory.store,
    owner,
    link.connection.id
  )
  const { replies } = (await listed.json()) as {
    replies: {
      deliveryKey: string
      replyId: string
      sealed: { enc: string; ciphertext: string }
    }[]
  }
  const opened = await openExternalAgentReply({
    privateKey: link.device.privateKey,
    connectionId: link.connection.id,
    reply: replies[0]!,
  })
  expect(opened.attachments).toEqual([
    { url: 'https://example.com/chart.png', name: 'Chart', mimeType: 'image/png' },
  ])
})

test('reply and post keep optional sequence metadata inside the seal, and reject invalid sequence', async () => {
  const memory = memoryStore()
  const link = await connect(memory)
  const claim = await deliver(memory, link.connection.id, 'm-seq')
  const call = async (name: string, args: Record<string, unknown>) =>
    (
      await externalAgentMcpResponse(
        new Request('https://adea.test/api/mcp/external-agents', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${link.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        }),
        memory.store
      )
    ).json()
  const second = await call('reply', {
    claim,
    text: 'part two',
    reply_id: 'seq-2',
    sequence: 2,
    of: 2,
  })
  expect(second.result.isError).toBeUndefined()
  const posted = await call('post', {
    role: 'assistant',
    text: 'posted part',
    message_id: 'post-1',
    part: 1,
    of: 2,
    sequence_id: 'answer-a',
  })
  expect(posted.result.isError).toBeUndefined()
  const bad = await call('reply', { claim, text: 'bad', reply_id: 'seq-bad', sequence: 0 })
  expect(bad.result.structuredContent).toMatchObject({ refused: 'sequence_invalid' })
  const opened = []
  for (const reply of memory.replies) {
    opened.push(
      await openExternalAgentReply({
        privateKey: link.device.privateKey,
        connectionId: link.connection.id,
        reply,
      })
    )
  }
  expect(opened.find((item) => item.replyId === 'seq-2')).toMatchObject({ sequence: 2, of: 2 })
  expect(opened.find((item) => item.replyId === 'post-1')).toMatchObject({
    sequence: 1,
    of: 2,
    sequenceId: 'answer-a',
  })

  const receipts = await call('receipts', { ids: ['seq-2', 'missing'] })
  expect(receipts.result.structuredContent).toMatchObject({
    receipts: [
      { id: 'seq-2', state: 'waiting' },
      { id: 'missing', state: 'unknown' },
    ],
    seen: 'unavailable',
  })
  const stored = memory.replies.find((item) => item.replyId === 'seq-2')!
  stored.sealed = null as never
  const delivered = await call('receipts', { ids: ['seq-2'] })
  expect(delivered.result.structuredContent.receipts).toEqual([{ id: 'seq-2', state: 'delivered' }])
})

// #387 in a signed-in workspace: binding a link to a workspace agent, marking it set up, and posting
// the provider's replies as the agent, against an in-memory store. The routes check the request's
// shape and answer the store's refusals; ownership of the link is the store's to enforce.
import { expect, test } from 'bun:test'
import { EXTERNAL_AGENT_CAPABILITIES } from '@adea-ai/api-client/external-agents'
import type { ExternalAgentReplyPost } from '@adea-ai/db'
import {
  DEVICE_LEAD_PROFILE_PIN,
  type AgentSummary,
  type MessageSummary,
  type SealedMessageBody,
} from '@adea-ai/types'

import {
  externalAgentBindResponse,
  type ExternalAgentBindingStore,
  externalAgentReplyResponse,
  externalAgentSetupResponse,
} from '../src/server/external-agent-binding-request'
// The projection module itself, not the package: the package entry is server-only, and this module
// needs nothing from the database. It is what keeps the mirrored capabilities honest.
import { externalAgentProjection } from '../../../packages/db/src/external-agent-projection'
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
const workspaceId = '00000000-0000-4000-8000-0000000000aa'
const connectionId = '00000000-0000-4000-8000-000000000001'
const channelId = '00000000-0000-4000-8000-0000000000cc'

/** The store's refusals, shaped as `@adea-ai/db` throws them. */
const refusal = (code: 'not_found' | 'already_bound' | 'turn_ended') =>
  Object.assign(new Error(code), { name: 'ExternalAgentBindingError', code })

const view = (entry: { setupDone: boolean; agent: AgentSummary }) => ({
  ...entry.agent,
  external: externalAgentProjection({
    provider: 'grok_bot',
    state: 'ready',
    setupDone: entry.setupDone,
    ownerUserId: 'u-owner',
  }),
})

function memoryStore() {
  let next = 0
  const id = () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
  const links = new Map([[connectionId, { userId: 'u-owner', revoked: false }]])
  const bound = new Map<string, { connectionId: string; setupDone: boolean; agent: AgentSummary }>()
  const replies = new Map<string, MessageSummary>()
  const ownedAgent = (userId: string, agentId: string) => {
    const entry = bound.get(agentId)
    const link = entry && links.get(entry.connectionId)
    if (!entry || !link || link.userId !== userId || link.revoked) throw refusal('not_found')
    return entry
  }
  const store: ExternalAgentBindingStore = {
    async bind(principal, _workspaceId, input) {
      const link = links.get(input.connectionId)
      if (!link || link.userId !== principal.userId || link.revoked) throw refusal('not_found')
      if ([...bound.values()].some((entry) => entry.connectionId === input.connectionId))
        throw refusal('already_bound')
      const agent: AgentSummary = {
        createdAt: new Date(0).toISOString(),
        id: id(),
        lifecycleState: 'active',
        name: input.name,
        presentationMetadata: {},
        profile: {
          id: DEVICE_LEAD_PROFILE_PIN.profileId,
          state: 'available',
          version: DEVICE_LEAD_PROFILE_PIN.profileVersion,
        },
        revision: 0,
        updatedAt: new Date(0).toISOString(),
        workspaceId,
      }
      const entry = { connectionId: input.connectionId, setupDone: false, agent }
      bound.set(agent.id, entry)
      return view(entry)
    },
    async setUp(principal, _workspaceId, agentId) {
      const entry = ownedAgent(principal.userId, agentId)
      entry.setupDone = true
      return view(entry)
    },
    async reply(principal, _workspaceId, channel, input): Promise<ExternalAgentReplyPost> {
      const entry = ownedAgent(principal.userId, input.agentId)
      if (channel !== channelId) throw refusal('not_found')
      const key = `external-reply:${entry.connectionId}:${input.replyId}`
      const earlier = replies.get(key)
      if (earlier) return { message: earlier, created: false }
      const message = {
        id: input.id,
        bodySealed: input.bodySealed,
        sender: { kind: 'agent', agentId: input.agentId },
      } as unknown as MessageSummary
      replies.set(key, message)
      return { message, created: true }
    },
  }
  return { store, links, replies }
}

const json = (path: string, body: unknown) =>
  new Request(`https://adea.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

const sealed = (messageId: string, field: SealedMessageBody['field'] = 'body') => ({
  workspaceId: 'cp-workspace',
  messageId,
  field,
  ckv: 1,
  nonce: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'c2VhbGVk',
})

const bindPath = `/api/v1/workspaces/${workspaceId}/external-agent-bindings`
const repliesPath = `/api/v1/workspaces/${workspaceId}/channels/${channelId}/external-replies`

async function bind(memory: ReturnType<typeof memoryStore>) {
  const response = await externalAgentBindResponse(
    json(bindPath, { connectionId, name: ' Grok ' }),
    memory.store,
    owner,
    workspaceId
  )
  expect(response.status).toBe(201)
  return ((await response.json()) as { agent: AgentSummary }).agent
}

test('the projection mirrors what each provider shares and whether it can join groups', () => {
  for (const provider of ['grok_bot', 'openai_dot'] as const) {
    const projected = externalAgentProjection({
      provider,
      state: 'ready',
      setupDone: false,
      ownerUserId: 'u-owner',
    })
    expect(projected.sharedContext).toBe(EXTERNAL_AGENT_CAPABILITIES[provider].sharedContext)
    expect(projected.groups).toBe(EXTERNAL_AGENT_CAPABILITIES[provider].groups)
  }
})

test('binding answers the new agent, once per link, and only for the caller’s own link', async () => {
  const memory = memoryStore()
  const agent = await bind(memory)
  expect(agent.name).toBe('Grok')
  expect(agent.profile.state).toBe('available')
  expect(agent.profile.checkedAt).toBeString()
  expect(agent.external).toEqual({
    provider: 'grok_bot',
    state: 'ready',
    webhookSet: false,
    sharedContext: true,
    groups: true,
    ownerUserId: 'u-owner',
  })

  const again = await externalAgentBindResponse(
    json(bindPath, { connectionId, name: 'Grok' }),
    memory.store,
    owner,
    workspaceId
  )
  expect(again.status).toBe(409)
  expect(await again.json()).toMatchObject({ code: 'already_bound' })

  const theirs = await externalAgentBindResponse(
    json(bindPath, { connectionId, name: 'Grok' }),
    memoryStore().store,
    stranger,
    workspaceId
  )
  expect(theirs.status).toBe(404)
  expect(await theirs.json()).toMatchObject({ code: 'not_found' })
  expect(theirs.headers.get('cache-control')).toBe('private, no-store')
})

test('binding refuses a malformed body before the store is reached', async () => {
  for (const body of [
    'not json',
    [],
    {},
    { connectionId, name: '' },
    { connectionId, name: '   ' },
    { connectionId, name: 'x'.repeat(81) },
    { connectionId: 'not-a-uuid', name: 'Grok' },
    { connectionId, name: 'Grok', profileId: 'other' },
    { connectionId, name: 42 },
  ]) {
    const memory = memoryStore()
    const response = await externalAgentBindResponse(
      json(bindPath, body),
      memory.store,
      owner,
      workspaceId
    )
    expect({ body, status: response.status }).toEqual({ body, status: 400 })
  }
  const oversized = await externalAgentBindResponse(
    json(bindPath, { connectionId, name: 'Grok', pad: 'x'.repeat(5_000) }),
    memoryStore().store,
    owner,
    workspaceId
  )
  expect(oversized.status).toBe(400)
})

test('only the link owner marks it set up, with an empty body', async () => {
  const memory = memoryStore()
  const agent = await bind(memory)
  const setupPath = `${bindPath}/${agent.id}/setup`
  const refused = await externalAgentSetupResponse(
    json(setupPath, {}),
    memory.store,
    stranger,
    workspaceId,
    agent.id
  )
  expect(refused.status).toBe(404)
  const extra = await externalAgentSetupResponse(
    json(setupPath, { webhookSet: true }),
    memory.store,
    owner,
    workspaceId,
    agent.id
  )
  expect(extra.status).toBe(400)
  const badId = await externalAgentSetupResponse(
    json(setupPath, {}),
    memory.store,
    owner,
    workspaceId,
    'nope'
  )
  expect(badId.status).toBe(404)
  const done = await externalAgentSetupResponse(
    json(setupPath, {}),
    memory.store,
    owner,
    workspaceId,
    agent.id
  )
  expect(done.status).toBe(200)
  const body = (await done.json()) as { agent: AgentSummary }
  expect(body.agent.external?.webhookSet).toBe(true)
})

test('a reply posts once as the agent; a repeat reply id answers the first message', async () => {
  const memory = memoryStore()
  const agent = await bind(memory)
  const id = '00000000-0000-4000-8000-0000000000f1'
  const first = await externalAgentReplyResponse(
    json(repliesPath, { agentId: agent.id, replyId: 'r-1', id, bodySealed: sealed(id) }),
    memory.store,
    owner,
    workspaceId,
    channelId
  )
  expect(first.status).toBe(201)
  const posted = (await first.json()) as { message: MessageSummary }
  expect(posted.message.id).toBe(id)
  expect(posted.message.sender).toEqual({ kind: 'agent', agentId: agent.id })

  const resealedId = '00000000-0000-4000-8000-0000000000f2'
  const repeat = await externalAgentReplyResponse(
    json(repliesPath, {
      agentId: agent.id,
      replyId: 'r-1',
      id: resealedId,
      bodySealed: sealed(resealedId),
    }),
    memory.store,
    owner,
    workspaceId,
    channelId
  )
  expect(repeat.status).toBe(200)
  expect(await repeat.json()).toEqual(posted)

  const stolen = await externalAgentReplyResponse(
    json(repliesPath, { agentId: agent.id, replyId: 'r-2', id, bodySealed: sealed(id) }),
    memory.store,
    stranger,
    workspaceId,
    channelId
  )
  expect(stolen.status).toBe(404)
  expect(await stolen.json()).toMatchObject({ code: 'not_found' })
})

test('a group reply whose turn ended is refused as itself, so the desktop drops it', async () => {
  const memory = memoryStore()
  const agent = await bind(memory)
  const id = '00000000-0000-4000-8000-0000000000e1'
  const response = await externalAgentReplyResponse(
    json(repliesPath, { agentId: agent.id, bodySealed: sealed(id), id, replyId: 'r-1' }),
    {
      ...memory.store,
      reply: async () => {
        throw refusal('turn_ended')
      },
    },
    owner,
    workspaceId,
    channelId
  )
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'turn_ended' })
})

test('a reply must be a body sealed for the message id it names', async () => {
  const memory = memoryStore()
  const agent = await bind(memory)
  const id = '00000000-0000-4000-8000-0000000000f1'
  const other = '00000000-0000-4000-8000-0000000000f9'
  const valid = { agentId: agent.id, replyId: 'r-1', id, bodySealed: sealed(id) }
  for (const body of [
    {},
    { ...valid, bodySealed: sealed(other) },
    { ...valid, bodySealed: sealed(id, 'prompt') },
    { ...valid, bodySealed: { ...sealed(id), extra: true } },
    { ...valid, replyId: 'has space' },
    { ...valid, replyId: 'x'.repeat(129) },
    { ...valid, id: 'not-a-uuid' },
    { ...valid, agentId: 'not-a-uuid' },
    { ...valid, bodyText: 'plain text is never stored' },
    { agentId: agent.id, replyId: 'r-1', id },
  ]) {
    const response = await externalAgentReplyResponse(
      json(repliesPath, body),
      memory.store,
      owner,
      workspaceId,
      channelId
    )
    expect({ body, status: response.status }).toEqual({ body, status: 400 })
  }
  expect(memory.replies.size).toBe(0)
})

test('a store failure that is not a binding refusal reaches the route’s error table', async () => {
  const failing: ExternalAgentBindingStore = {
    bind: async () => {
      throw new Error('Agent unavailable')
    },
    setUp: async () => {
      throw new Error('Agent unavailable')
    },
    reply: async () => {
      throw new Error('Message idempotency conflict')
    },
  }
  await expect(
    externalAgentBindResponse(
      json(bindPath, { connectionId, name: 'Grok' }),
      failing,
      owner,
      workspaceId
    )
  ).rejects.toThrow('Agent unavailable')
  const id = '00000000-0000-4000-8000-0000000000f1'
  await expect(
    externalAgentReplyResponse(
      json(repliesPath, {
        agentId: connectionId,
        replyId: 'r-1',
        id,
        bodySealed: sealed(id),
      }),
      failing,
      owner,
      workspaceId,
      channelId
    )
  ).rejects.toThrow('Message idempotency conflict')
})

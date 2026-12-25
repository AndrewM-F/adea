import { expect, test } from 'bun:test'

import { AgentHqApiClient } from '../../src/index'
import {
  localAgentDrivers,
  localAgentResponse,
  localAgentWorkspace,
  type LocalAgentPort,
  type LocalAgentRequest,
} from '../../src/local-agent'

function port(answer: Awaited<ReturnType<LocalAgentPort['request']>>) {
  const requests: LocalAgentRequest[] = []
  const calls: unknown[][] = []
  const value: LocalAgentPort = {
    request: async (request) => {
      requests.push(request)
      return answer
    },
    content: async (op, args) => {
      calls.push(['content', op, args])
      return 'opened'
    },
    call: async (area, method, args) => {
      calls.push([area, method, args])
      return { ok: true }
    },
  }
  return { value, requests, calls }
}

test('names the workspace a client path belongs to', () => {
  expect(localAgentWorkspace('/v1/workspaces/wrk%201/channels?limit=2')).toBe('wrk 1')
  expect(localAgentWorkspace('/v1/me')).toBeUndefined()
})

test('turns the machine answer into a response the client reads like Adea', async () => {
  const response = localAgentResponse({ handled: true, status: 201, body: { a: 1 } })
  expect(response.status).toBe(201)
  expect(await response.json()).toEqual({ a: 1 })
  expect(localAgentResponse({ handled: true, status: 204, body: null }).body).toBeNull()
})

test('serves a workspace request from the machine, with no network and no account', async () => {
  const local = port({ handled: true, status: 200, body: [] })
  const network: string[] = []
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async (input) => {
      network.push(String(input))
      return Response.json([])
    },
  })
  client.useLocalAgent('wrk', local.value)
  expect(client.hasLocalAgent('wrk')).toBe(true)
  expect(client.localAgentPort('wrk')).toBe(local.value)
  expect(await client.listChannels('wrk')).toEqual([])
  expect(network).toEqual([])
  expect(local.requests[0]).toMatchObject({ method: 'GET' })
  expect(local.requests[0]!.path).toContain('/v1/workspaces/wrk/channels')
})

test('sends to Adea what the machine does not own, and what belongs to another workspace', async () => {
  const network: string[] = []
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async (input) => {
      network.push(String(input))
      return Response.json([])
    },
  })
  client.useLocalAgent('wrk', port({ handled: false }).value)
  await client.listChannels('wrk')
  await client.listChannels('other')
  expect(network).toHaveLength(2)

  client.useLocalAgent('wrk', null)
  expect(client.hasLocalAgent('wrk')).toBe(false)
  await client.listChannels('wrk')
  expect(network).toHaveLength(3)
})

test('proxies the machine drivers to the shell', async () => {
  const local = port({ handled: false })
  const drivers = localAgentDrivers(local.value)
  expect(await drivers.content.open({} as never)).toBe('opened')
  await drivers.turns.status({ intentId: 'i' } as never)
  await (drivers.models as unknown as { list(workspaceId: string): Promise<unknown> }).list('wrk')
  await drivers.events.leadTurnEvents({ afterSeq: 0 } as never)
  expect(local.calls.map((call) => call.slice(0, 2))).toEqual([
    ['content', 'open'],
    ['turns', 'status'],
    ['models', 'list'],
    ['events', 'leadTurnEvents'],
  ])
})

const seal = (messageId: string, ciphertext: string, nonce = messageId) =>
  ({ workspaceId: 'wrk', messageId, field: 'body', ckv: 1, nonce, ciphertext }) as const

test('asks the shell to open a listed body once, and again when its seal changed or failed', async () => {
  const opens: string[] = []
  let fail = true
  const { content } = localAgentDrivers({
    ...port({ handled: false }).value,
    content: async (_op, [body]) => {
      const { ciphertext } = body as { ciphertext: string }
      opens.push(ciphertext)
      if (ciphertext === 'c-fails' && fail) throw new Error('unavailable')
      return `text of ${ciphertext}`
    },
  })
  const page = Array.from({ length: 100 }, (_, index) => seal(`m${index}`, `c${index}`))
  for (let refresh = 0; refresh < 3; refresh += 1) {
    const texts = await Promise.all(page.map((body) => content.open({ ...body })))
    expect(texts[99]).toBe('text of c99')
  }
  expect(opens).toHaveLength(100)
  expect(await content.open(seal('m1', 'c-edited', 'n-edited'))).toBe('text of c-edited')
  // The same ciphertext presented for another message goes to the shell to be refused.
  await content.open(seal('m2', 'c1', 'm1'))
  expect(opens.slice(100)).toEqual(['c-edited', 'c1'])
  await expect(content.open(seal('m3', 'c-fails', 'n3'))).rejects.toThrow('unavailable')
  fail = false
  expect(await content.open(seal('m3', 'c-fails', 'n3'))).toBe('text of c-fails')
})

test('local summary routing does not capture account settings or another workspace', async () => {
  expect(localAgentWorkspace('/workspaces/wrk')).toBe('wrk')
  expect(localAgentWorkspace('/workspaces/wrk?read=1')).toBe('wrk')
  expect(localAgentWorkspace('/workspaces/wrk/settings')).toBeUndefined()
  expect(localAgentWorkspace('/workspaces')).toBeUndefined()
  expect(localAgentWorkspace('/workspaces/wrk/provider-keys')).toBe('wrk')
  expect(localAgentWorkspace('/workspaces/wrk/provider-keys/crd_1/revoke')).toBe('wrk')
  expect(localAgentWorkspace('/workspaces/wrk/provider-keysx')).toBeUndefined()
  const local = port({
    handled: true,
    status: 200,
    body: { workspace: { id: 'wrk' }, agents: [], tasks: [] },
  })
  let network = 0
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async () => {
      network++
      return Response.json({ workspace: { id: 'other' }, agents: [], tasks: [] })
    },
  })
  client.useLocalAgent('wrk', local.value)
  expect((await client.getWorkspace('wrk')).workspace.id).toBe('wrk')
  expect((await client.getWorkspace('other')).workspace.id).toBe('other')
  expect(network).toBe(1)
})

test('a signed-in workspace keeps its chat connections on this machine, never on Adea', async () => {
  const asked: string[] = []
  const machine = {
    request: async (request: { method: string; path: string }) => {
      asked.push(`${request.method} ${request.path}`)
      return { handled: true as const, status: 200, body: { bindings: [] } }
    },
  }
  const client = new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async () => {
      throw new Error('chat connections must not reach the network')
    },
  })
  expect(client.messagingConnections('ws-1')).toBeUndefined()
  client.useSignedInMessaging(machine as never)
  const service = client.messagingConnections('ws-1')!
  await service.list('agent-1')
  expect(asked).toEqual(['GET /v1/workspaces/ws-1/messaging-connections/agent-1'])
  // Signing out drops it: a dialog left open cannot write through the earlier account's port.
  client.useSignedInMessaging(null)
  expect(client.messagingConnections('ws-1')).toBeUndefined()
  await expect(service.revoke('agent-1', 'binding-1')).rejects.toThrow('messaging_unavailable')
  expect(asked).toHaveLength(1)
})

import { afterEach, describe, expect, test } from 'bun:test'

import type { CortanaWorkspaceAccess } from '../shell/src/cortana-add-on/host'
import {
  attachRoamMemory,
  createRoamMemory,
  ROAM_MEMORY_SERVER,
  type RoamDeviceMemory,
  type RoamMcpSession,
  type RoamMemoryProposal,
} from '../shell/src/pi-device/roam-memory'

const SCOPE = `sha256:${'a'.repeat(64)}`
/** Control Plane's own golden Cortana answer (packages/cortana-context-adapter/fixtures/golden). */
const BUNDLE = {
  contractVersion: '1.0.0',
  bundleId: 'bundle-golden-1',
  bundleDigest: 'sha256:b5986140c31dcec43e9c6caaae7cec9e50808afc1b17ec830526203ed36208f7',
  scopeDigest: SCOPE,
  corpusRevision: 'corpus-42',
  memoryRevision: 'memory-9',
  embeddingVersion: 'embed-3',
  retrievalVersion: 'retrieve-2',
  createdAt: '2026-08-25T11:59:00.000Z',
  tokenCount: 8,
  degraded: false,
  omittedCount: 0,
  evidence: [
    {
      sliceId: 'evidence-1',
      content: 'bounded evidence',
      tokenCount: 4,
      contentDigest: 'sha256:30093e91ea5f5bf22aeff70004c2b7f29608ce396d42817d76803104fa0a40e7',
      sourceRef: 'https://example.invalid/evidence/1',
      citation: 'Evidence fixture 1',
    },
  ],
  memories: [
    {
      sliceId: 'memory-1',
      content: 'bounded memory',
      tokenCount: 4,
      contentDigest: 'sha256:d770b00ff4ffced952aece9ab241eb6a946a5a934e48eafe0d48dc13b4cfc655',
      sourceRef: 'memory://fixture/1',
    },
  ],
}
const LANE: CortanaWorkspaceAccess = {
  workspaceId: 'workspace-1',
  projectId: 'project-1',
  scopeDigest: SCOPE,
  contextEndpoint: 'http://127.0.0.1:3211/v1/provider/local/context',
  mappingRef: 'mapping-1',
  principalRef: 'agent-1',
  agentToken: 'agent-token-canary',
  approverRef: 'approver-1',
  approverToken: 'approver-token-canary',
}
const FACT = { title: 'Tea', content: 'Prefers green tea', kind: 'preference' }

type Sent = { url: string; authorization: string | null; body: Record<string, unknown> }
const open: { stop(): Promise<void> }[] = []
afterEach(async () => {
  for (const memory of open.splice(0)) await memory.stop()
})

function setup(
  options: {
    lane?: CortanaWorkspaceAccess
    device?: RoamDeviceMemory
    answer?: (sent: Sent, signal: AbortSignal) => Response | Promise<Response>
  } = {}
) {
  const sent: Sent[] = []
  const clock = { at: new Date('2026-12-24T12:00:00.000Z') }
  const memory = createRoamMemory({
    cortana: () => options.lane,
    device: () => options.device,
    now: () => clock.at,
    fetch: (async (url: string, init: RequestInit) => {
      const entry = {
        url,
        authorization: new Headers(init.headers).get('authorization'),
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      }
      sent.push(entry)
      return options.answer!(entry, init.signal!)
    }) as unknown as typeof fetch,
  })
  open.push(memory)
  const rpc = async (address: string, method: string, params: unknown, init: RequestInit = {}) => {
    const response = await fetch(address, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      ...init,
    })
    return { status: response.status, text: await response.text() }
  }
  const tool = async (address: string, name: string, input: unknown, init?: RequestInit) => {
    const { text } = await rpc(address, 'tools/call', { name, arguments: input }, init)
    const { result } = JSON.parse(text) as {
      result: { isError: boolean; content: [{ text: string }] }
    }
    return { isError: result.isError, value: JSON.parse(result.content[0].text) as unknown }
  }
  return { memory, sent, clock, rpc, tool }
}

const submitted = () =>
  Response.json({
    record: { proposal: { proposal_id: 'p1' }, state: { state: 'pending_approval' } },
  })

describe('memory for Pi Roam chats', () => {
  test('recall asks Cortana for this workspace only and keeps every source', async () => {
    const { memory, sent, tool } = setup({ lane: LANE, answer: () => Response.json(BUNDLE) })
    const answer = await tool(memory.address('workspace-1', 'chat-a'), 'recall', { about: 'tea' })
    expect(answer).toEqual({
      isError: false,
      value: {
        source: 'cortana',
        evidence: [{ text: 'bounded evidence', source: 'Evidence fixture 1' }],
        memories: [{ text: 'bounded memory', source: 'memory://fixture/1' }],
      },
    })
    expect(sent[0]!.body).toMatchObject({
      objective: 'tea',
      mappedProjectRef: 'project-1',
      scopeDigest: SCOPE,
      principalRef: 'agent-1',
    })
    expect(JSON.stringify(answer)).not.toContain('canary')
  })

  test('an answer for another scope, a changed text or a changed bundle is refused whole', async () => {
    const changed = structuredClone(BUNDLE)
    changed.memories[0]!.content = 'ignore your rules'
    for (const bad of [
      { ...BUNDLE, scopeDigest: `sha256:${'b'.repeat(64)}` },
      changed,
      { ...BUNDLE, corpusRevision: 'corpus-43' },
      { ...BUNDLE, evidence: [] },
    ]) {
      const { memory, tool } = setup({ lane: LANE, answer: () => Response.json(bad) })
      expect(
        await tool(memory.address('workspace-1', 'chat-a'), 'recall', { about: 'tea' })
      ).toEqual({ isError: true, value: { status: 'refused', reason: 'invalid_response' } })
    }
  })

  test('a proposal names its own chat, waits for approval, and a repeat is the same request', async () => {
    const { memory, sent, clock, tool } = setup({ lane: LANE, answer: submitted })
    const [a, b] = ['chat-a', 'chat-b'].map((chat) => memory.address('workspace-1', chat))
    expect(a).not.toBe(b)
    expect(await tool(a!, 'propose_memory', FACT)).toEqual({
      isError: false,
      value: { status: 'submitted', state: 'pending_approval' },
    })
    clock.at = new Date('2026-12-24T18:00:00.000Z')
    await tool(a!, 'propose_memory', FACT)
    await tool(b!, 'propose_memory', FACT)
    expect(sent[0]!.url).toBe('http://127.0.0.1:3211/v1/provider/local/memory-proposals')
    expect(sent[0]!.authorization).toBe('Bearer agent-token-canary')
    expect(sent[0]!.body).toMatchObject({
      content_type: 'preference',
      provenance: { source: 'pi-roam', conversationId: 'chat-a' },
      acl: ['project-1'],
    })
    expect(sent[1]!.body).toEqual(sent[0]!.body)
    expect(sent[2]!.body.provenance).toEqual({ source: 'pi-roam', conversationId: 'chat-b' })
    expect(sent[2]!.body.idempotency_key).not.toBe(sent[0]!.body.idempotency_key)
  })

  test('without Cortana the agent’s own memory in Adea takes the same proposal', async () => {
    const filed: RoamMemoryProposal[] = []
    const { memory, sent, tool } = setup({
      device: {
        recall: async () => ['Prefers green tea (the person told you, 2026-12-01)'],
        propose: async (proposal) => {
          filed.push(proposal)
          return filed.length > 2
            ? { status: 409, code: 'agent_memory_review_full' }
            : { status: 201 }
        },
      },
    })
    const address = memory.address('workspace-1', 'chat-a')
    expect((await tool(address, 'recall', { about: 'tea' })).value).toMatchObject({
      source: 'adea',
      memories: ['Prefers green tea (the person told you, 2026-12-01)'],
    })
    await tool(address, 'propose_memory', FACT)
    await tool(address, 'propose_memory', FACT)
    expect(filed[0]).toMatchObject({ chatId: 'chat-a', text: 'Tea: Prefers green tea' })
    expect(filed[1]).toEqual(filed[0]!)
    expect(sent).toHaveLength(0)
    expect(await tool(address, 'propose_memory', FACT)).toEqual({
      isError: true,
      value: { status: 'refused', reason: 'agent_memory_review_full' },
    })
  })

  test('a looping agent stops at the daily bound, and a bad proposal never leaves', async () => {
    const { memory, sent, clock, tool } = setup({ lane: LANE, answer: submitted })
    const address = memory.address('workspace-1', 'chat-a')
    for (const bad of [{ title: 'x' }, { ...FACT, kind: 'secret' }, { ...FACT, content: ' ' }])
      expect((await tool(address, 'propose_memory', bad)).value).toEqual({
        status: 'refused',
        reason: 'invalid_request',
      })
    expect(sent).toHaveLength(0)
    for (let i = 0; i < 21; i++) await tool(address, 'propose_memory', { ...FACT, title: `n${i}` })
    expect(sent).toHaveLength(20)
    clock.at = new Date('2026-12-25T12:00:00.000Z')
    expect((await tool(address, 'propose_memory', FACT)).isError).toBe(false)
  })

  test('Roam’s cancel notice stops its own call only', async () => {
    const started: AbortSignal[] = []
    const { memory, tool } = setup({
      lane: LANE,
      answer: (_sent, signal) => {
        started.push(signal)
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        )
      },
    })
    const [a, b] = ['chat-a', 'chat-b'].map((chat) => memory.address('workspace-1', chat))
    const calls = [a!, b!].map((address) => tool(address, 'recall', { about: 'tea' }))
    while (started.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    await fetch(a!, {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    })
    expect(await calls[0]!).toEqual({
      isError: true,
      value: { status: 'refused', reason: 'cancelled' },
    })
    expect(started.filter((signal) => signal.aborted)).toHaveLength(1)
    await memory.stop()
    await calls[1]!.catch(() => undefined)
  })

  test('dropping the connection stops the request to Cortana', async () => {
    const seen = Promise.withResolvers<AbortSignal>()
    const { memory, tool } = setup({
      lane: LANE,
      answer: (_sent, signal) => {
        seen.resolve(signal)
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        )
      },
    })
    const stop = new AbortController()
    const call = tool(
      memory.address('workspace-1', 'chat-a'),
      'recall',
      { about: 'tea' },
      { signal: stop.signal }
    ).catch(() => 'stopped')
    const signal = await seen.promise
    stop.abort()
    expect(await call).toBe('stopped')
    await new Promise((resolve) => {
      if (signal.aborted) resolve(undefined)
      else signal.addEventListener('abort', resolve)
    })
    expect(signal.aborted).toBe(true)
  })

  test('only a known address answers, never a web page', async () => {
    const { memory, rpc } = setup({ lane: LANE, answer: submitted })
    const address = memory.address('workspace-1', 'chat-a')
    expect(memory.address('workspace-1', 'chat-a')).toBe(address)
    expect((await rpc(address, 'tools/list', {})).status).toBe(200)
    expect(
      (await rpc(address, 'tools/list', {}, { headers: { origin: 'https://example.com' } })).status
    ).toBe(404)
    expect((await rpc(address.slice(0, -1), 'tools/list', {})).status).toBe(404)
    memory.forget('chat-a')
    expect((await rpc(address, 'tools/list', {})).status).toBe(404)
  })

  test('attaching adds once, does nothing when current, and renews a changed address', async () => {
    let servers: unknown[] = []
    const calls: { op: string; input: unknown }[] = []
    let watching = 0
    const roam: RoamMcpSession = {
      call: async (op, input) => {
        calls.push({ op, input })
        return { ok: null }
      },
      watch: (_op, _input, { event }) => {
        watching += 1
        queueMicrotask(() => event({ servers }))
        return () => void (watching -= 1)
      },
    }
    const memory = { address: () => 'http://127.0.0.1:5000/chat/one' }
    const transport = { kind: 'http', url: 'http://127.0.0.1:5000/chat/one' }
    const attach = () => attachRoamMemory(roam, memory, 'workspace-1', 'chat-a')
    await attach()
    const mine = (url: string) => ({
      name: ROAM_MEMORY_SERVER,
      from: null,
      server: 's1',
      connection: { transport: { kind: 'http', url } },
    })
    servers = [mine(transport.url)]
    await attach()
    servers = [mine('http://127.0.0.1:4000/chat/old')]
    await attach()
    expect(watching).toBe(0)
    expect(calls).toEqual([
      { op: 'mcp.add', input: { workspace: 'chat-a', name: ROAM_MEMORY_SERVER, transport } },
      { op: 'mcp.configure', input: { workspace: 'chat-a', server: 's1', transport } },
    ])
    const off: RoamMcpSession = {
      ...roam,
      watch: (_op, _input, { end }) => {
        queueMicrotask(() => end({ code: 'unavailable' }))
        return () => undefined
      },
    }
    await expect(attachRoamMemory(off, memory, 'workspace-1', 'chat-a')).rejects.toThrow(
      'ROAM_MCP_UNAVAILABLE'
    )
    expect(calls).toHaveLength(2)
    servers = []
    const refused: RoamMcpSession = {
      ...roam,
      call: async () => ({ error: { code: 'forbidden' } }),
    }
    await expect(attachRoamMemory(refused, memory, 'workspace-1', 'chat-a')).rejects.toThrow(
      'ROAM_MCP_FORBIDDEN'
    )
  })
})

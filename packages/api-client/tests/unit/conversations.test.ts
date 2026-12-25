import { describe, expect, test } from 'bun:test'

import { AgentHqApiClient } from '../../src'
import { machineContent } from '../fixtures/machine-content'
import { sealedNamesAnswer } from '../fixtures/sealed-names'

describe('conversation API client', () => {
  test('starts distinct topics with caller retry keys while default opening stays separate', async () => {
    const requests: Request[] = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        const asked = sealedNamesAnswer(input)
        if (asked) return asked
        requests.push(new Request(`https://test${input}`, init))
        return Response.json({ channel: { id: 'topic-1' } })
      },
    })
    await client.createDirectAgentTopic('workspace/1', {
      agentId: 'agent-1',
      idempotencyKey: 'topic-request-1',
      title: 'Architecture',
    })
    await client.createDirectAgentTopic('workspace/1', {
      agentId: 'agent-1',
      idempotencyKey: 'topic-request-2',
      title: 'Launch',
    })
    await client.createDirectAgentChannel('workspace/1', 'agent-1')
    expect(requests.map((request) => request.headers.get('idempotency-key'))).toEqual([
      'topic-request-1',
      'topic-request-2',
      'direct-agent:agent-1',
    ])
    expect(await requests[0]!.json()).toEqual({
      agentId: 'agent-1',
      kind: 'direct_agent',
      mode: 'new_topic',
      title: 'Architecture',
    })
    expect(await requests[2]!.json()).toEqual({
      agentId: 'agent-1',
      kind: 'direct_agent',
      title: 'Direct conversation',
    })
  })
  test('adds people to a direct conversation with a versioned selection on its participants', async () => {
    const requests: Request[] = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        requests.push(new Request(`https://test${input}`, init))
        return Response.json({ channel: { id: 'topic-1', kind: 'group' } })
      },
    })
    const result = await client.convertToGroup(
      'workspace/1',
      'topic/1',
      { agents: [{ agentId: 'agent-2', workspaceId: 'workspace/1' }], humans: ['user-2'] },
      4
    )
    expect(result.channel).toMatchObject({ id: 'topic-1', kind: 'group' })
    const [request] = requests
    expect(request?.method).toBe('POST')
    expect(new URL(request!.url).pathname).toBe(
      '/api/v1/workspaces/workspace%2F1/channels/topic%2F1/participants'
    )
    expect(request?.headers.get('if-match')).toBe('4')
    expect(await request!.json()).toEqual({
      selection: {
        agents: [{ agentId: 'agent-2', workspaceId: 'workspace/1' }],
        humans: ['user-2'],
      },
    })
  })
  test('uses versioned Channel and Message routes with conflict and retry metadata', async () => {
    const requests: Request[] = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        const asked = sealedNamesAnswer(input)
        if (asked) return asked
        requests.push(new Request(`https://test${input}`, init))
        return Response.json({ channel: { id: 'channel-1' }, message: { id: 'message-1' } })
      },
    })
    client.useMachineContent('workspace/1', machineContent)
    await client.createGroupChannel('workspace/1', {
      idempotencyKey: 'group-1',
      title: 'Group',
    })
    await client.createMessage('workspace/1', 'channel/1', {
      bodyText: 'Hello',
      idempotencyKey: 'message-1',
    })
    await client.editMessage('workspace/1', 'message/1', { bodyText: 'Edited' }, 1)

    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      '/api/v1/workspaces/workspace%2F1/channels',
      '/api/v1/workspaces/workspace%2F1/channels/channel%2F1/messages',
      '/api/v1/workspaces/workspace%2F1/messages/message%2F1',
    ])
    expect(requests[0]?.headers.get('idempotency-key')).toBe('group-1')
    expect(requests[1]?.headers.get('idempotency-key')).toBe('message-1')
    expect(requests[2]?.headers.get('if-match')).toBe('1')
  })

  test('encodes stable Message pagination', async () => {
    let request: Request | undefined
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        request = new Request(`https://test${input}`, init)
        return Response.json({ messages: [] })
      },
    })
    await client.listMessages('w', 'c', { afterSequence: 42, limit: 25, threadRootMessageId: 'm' })
    expect(request?.url).toBe(
      'https://test/api/v1/workspaces/w/channels/c/messages?afterSequence=42&limit=25&threadRootMessageId=m'
    )
  })

  // The route answers 400 for a limit outside 1-100. The client used to forward
  // whatever it was given, so an out-of-range value was a guaranteed rejection
  // rather than a well-defined request. Clamped, not forwarded.
  test('clamps an out-of-range message limit to the bound the route accepts', async () => {
    let request: Request | undefined
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        request = new Request(`https://test${input}`, init)
        return Response.json({ messages: [] })
      },
    })
    await client.listMessages('w', 'c', { limit: 5_000 })
    expect(new URL(request!.url).searchParams.get('limit')).toBe('100')
    await client.listMessages('w', 'c', { limit: 0 })
    expect(new URL(request!.url).searchParams.get('limit')).toBe('1')
    await client.listMessages('w', 'c', { limit: Number.NaN })
    expect(new URL(request!.url).searchParams.get('limit')).toBe('50')
  })

  test('reads the tail and the page before a sequence, keeping the older-page cursor', async () => {
    const urls: string[] = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        urls.push(new Request(`https://test${input}`, init).url)
        return Response.json({ messages: [], nextBeforeSequence: 7 })
      },
    })
    const tail = await client.listMessages('w', 'c', { tail: true, limit: 20 })
    const older = await client.listMessages('w', 'c', { beforeSequence: 7, limit: 20 })
    expect(urls).toEqual([
      'https://test/api/v1/workspaces/w/channels/c/messages?tail=true&limit=20',
      'https://test/api/v1/workspaces/w/channels/c/messages?beforeSequence=7&limit=20',
    ])
    expect(tail.nextBeforeSequence).toBe(7)
    expect(older.nextBeforeSequence).toBe(7)
  })
})

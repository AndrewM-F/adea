import { describe, expect, test } from 'bun:test'

import { AgentHqApiClient } from '../../src'

describe('read state and workspace search API client', () => {
  test('encodes scoped routes, bodies, pagination, and cancellation', async () => {
    const requests: Request[] = []
    const signals: Array<AbortSignal | null | undefined> = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        signals.push(init?.signal)
        requests.push(new Request(`https://test${input}`, init))
        return Response.json(
          input.toString().includes('/search') ? { results: [] } : { readState: [] }
        )
      },
    })
    await client.getReadState('workspace/1')
    await client.setChannelReadState('workspace/1', 'channel/1', {
      action: 'read',
      lastReadSequence: 42,
    })
    await client.setThreadReadState('workspace/1', 'channel/1', 'message/1', {
      action: 'unread',
    })
    await client.markAllRead('workspace/1')
    const abort = new AbortController()
    await client.searchWorkspace('workspace/1', 'release notes', {
      limit: 20,
      offset: 40,
      signal: abort.signal,
    })

    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      '/api/v1/workspaces/workspace%2F1/read-state',
      '/api/v1/workspaces/workspace%2F1/read-state/channels/channel%2F1',
      '/api/v1/workspaces/workspace%2F1/read-state/threads/message%2F1',
      '/api/v1/workspaces/workspace%2F1/read-state',
      '/api/v1/workspaces/workspace%2F1/search',
    ])
    expect(await requests[1]!.json()).toEqual({ action: 'read', lastReadSequence: 42 })
    expect(await requests[2]!.json()).toEqual({ action: 'unread', channelId: 'channel/1' })
    expect(await requests[3]!.json()).toEqual({ action: 'read_all' })
    expect(new URL(requests[4]!.url).searchParams.toString()).toBe(
      'q=release+notes&limit=20&offset=40'
    )
    expect(signals[4]).toBe(abort.signal)
  })

  test('a mark asks only this machine for its own conversation alone', async () => {
    const asked: string[] = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input) => {
        asked.push(String(input))
        return Response.json({ readState: [] })
      },
    })
    client.useLocalAgent('local', {
      request: async ({ path }) => {
        asked.push(path)
        return { handled: true, status: 200, body: { readState: [], partial: true } }
      },
      content: async () => undefined,
      call: async () => undefined,
    })
    for (const workspace of ['local', 'hosted']) {
      await client.setChannelReadState(workspace, 'c', { action: 'read' })
      await client.setThreadReadState(workspace, 'c', 'm', { action: 'read' })
    }
    expect(asked).toEqual([
      '/v1/workspaces/local/read-state/channels/c?answer=channel',
      '/v1/workspaces/local/read-state/threads/m?answer=channel',
      '/api/v1/workspaces/hosted/read-state/channels/c',
      '/api/v1/workspaces/hosted/read-state/threads/m',
    ])
  })
})

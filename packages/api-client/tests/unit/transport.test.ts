import { describe, expect, test } from 'bun:test'

import { createApiClient } from '../../src'

describe('API client transport', () => {
  test('appends every path to the base, so no path can take the sign-in to another origin', async () => {
    const requested: string[] = []
    const client = createApiClient({
      baseUrl: 'https://hq.example/api/',
      getAccessToken: () => 'token',
      fetchImpl: async (input) => {
        requested.push(String(input))
        return Response.json({})
      },
    })
    await client.relayJson('https://elsewhere.example/steal', {})
    await client.relayJson('//elsewhere.example/steal', {})
    await client.relayJson('/v1/relay/presence', {})
    expect(requested).toEqual([
      'https://hq.example/api/https://elsewhere.example/steal',
      'https://hq.example/api/elsewhere.example/steal',
      'https://hq.example/api/v1/relay/presence',
    ])
  })

  test('the event stream uses the REST base and the REST sign-in headers', () => {
    const client = createApiClient({
      baseUrl: 'https://hq.example/api/',
      client: 'desktop',
      getDesktopSession: () => ({ credential: 'desktop-secret', sessionId: 'session-1' }),
    })
    expect(client.workspaceEventStreamUrl('workspace/1')).toBe(
      'https://hq.example/api/v1/workspaces/workspace%2F1/events'
    )
    expect(client.eventStreamHeaders()).toEqual({
      accept: 'text/event-stream',
      authorization: 'Desktop desktop-secret',
      'x-adea-client': 'desktop',
      'x-adea-desktop-session': 'session-1',
    })
  })
})

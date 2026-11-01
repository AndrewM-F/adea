import { describe, expect, test } from 'bun:test'
import { createApiClient } from '../../src'

describe('Workspace Skills and provider keys API client', () => {
  test('reads one registered node inventory with encoded workspace, node and cursor', async () => {
    let request: Request | undefined
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        request = new Request(input, init)
        return Response.json({
          discovery: { state: 'unavailable', code: 'CONTROL_PLANE_UNAVAILABLE' },
          connections: [],
        })
      },
    })
    const result = await client.listRuntimeNodeConnections('workspace 1', 'node/1', 'cur_abc+def')
    expect(request?.method).toBe('GET')
    expect(request?.url).toBe(
      'https://hq.example/api/v1/workspaces/workspace%201/runtime-nodes/node%2F1/connections?cursor=cur_abc%2Bdef'
    )
    expect(result.discovery.state).toBe('unavailable')
  })
  test('a launch decision answers with its raw status, including a denial', async () => {
    const requests: Request[] = []
    let status = 200
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init))
        return status === 200
          ? Response.json({ requestId: 'req_1', data: { resolutionDigest: 'sha256:x' } })
          : status === 503
            ? new Response('not json', { status })
            : Response.json(
                { requestId: 'req_1', error: { code: 'AUTO_MODE_EXPLICIT_PIN' } },
                { status }
              )
      },
    })
    const envelope = { operation: 'decision.resolve', requestId: 'req_1', parameters: {} }
    expect(await client.resolveDecision('workspace 1', envelope)).toEqual({
      status: 200,
      body: { requestId: 'req_1', data: { resolutionDigest: 'sha256:x' } },
    })
    status = 422
    expect(await client.resolveDecision('workspace 1', envelope)).toEqual({
      status: 422,
      body: { requestId: 'req_1', error: { code: 'AUTO_MODE_EXPLICIT_PIN' } },
    })
    status = 503
    expect(await client.resolveDecision('workspace 1', envelope)).toEqual({
      status: 503,
      body: null,
    })
    expect(requests.map((request) => [request.method, new URL(request.url).pathname])).toEqual(
      Array.from({ length: 3 }, () => ['POST', '/api/workspaces/workspace%201/decisions/resolve'])
    )
    expect(await requests[0]!.json()).toEqual(envelope)
  })
  test('routes every call under the workspace and keeps secrets out of URLs', async () => {
    const requests: Request[] = []
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({})
      },
    })
    const key = 'idempotency-key-0001'
    await client.listWorkspaceSkills('workspace 1')
    await client.listWorkspaceAgentProfiles('workspace 1', 'cur_next')
    await client.publishWorkspaceSkill('workspace 1', {
      content: { instructions: 'x' },
      displayName: 'Release notes',
      idempotencyKey: key,
      manifest: { semanticVersion: '1.0.0' },
    })
    await client.changeWorkspaceCatalogLifecycle(
      'workspace 1',
      { action: 'deprecate', id: 'skl_1', kind: 'skill' },
      { idempotencyKey: key, reason: 'Replaced' }
    )
    await client.changeWorkspaceCatalogLifecycle(
      'workspace 1',
      { action: 'revoke', id: 'prf_1', kind: 'profile' },
      { idempotencyKey: key, reason: 'Retired' }
    )
    await client.listProviderKeys('workspace 1')
    await client.createProviderKey('workspace 1', {
      connectorRef: 'openai:default',
      idempotencyKey: key,
      provider: 'openai',
      secret: 'secret-value-canary',
    })
    await client.rotateProviderKey('workspace 1', 'crd_1', {
      expectedRevision: 1,
      idempotencyKey: key,
      secret: 'secret-value-canary',
    })
    await client.revokeProviderKey('workspace 1', 'crd_1', { idempotencyKey: key })

    expect(
      requests.map((request) => [
        request.method,
        new URL(request.url).pathname + new URL(request.url).search,
      ])
    ).toEqual([
      ['GET', '/api/workspaces/workspace%201/skills'],
      ['GET', '/api/workspaces/workspace%201/skills/profiles?cursor=cur_next'],
      ['POST', '/api/workspaces/workspace%201/skills'],
      ['POST', '/api/workspaces/workspace%201/skills/skl_1/deprecate'],
      ['POST', '/api/workspaces/workspace%201/skills/profiles/prf_1/revoke'],
      ['GET', '/api/workspaces/workspace%201/provider-keys'],
      ['POST', '/api/workspaces/workspace%201/provider-keys'],
      ['POST', '/api/workspaces/workspace%201/provider-keys/crd_1/rotate'],
      ['POST', '/api/workspaces/workspace%201/provider-keys/crd_1/revoke'],
    ])
    for (const request of requests) expect(request.url).not.toContain('secret-value-canary')
    expect(await requests[6]!.json()).toMatchObject({ secret: 'secret-value-canary' })
    expect(requests[6]!.headers.get('content-type')).toBe('application/json')
  })
})

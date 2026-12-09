import { describe, expect, test } from 'bun:test'

import { AgentHqApiClient } from '../../src'

describe('Artifact API client', () => {
  test('uses authorized metadata routes without embedding location credentials', async () => {
    const requests: Request[] = []
    const client = new AgentHqApiClient({
      baseUrl: '/api',
      fetchImpl: async (input, init) => {
        requests.push(new Request(`https://test${input}`, init))
        return Response.json({ artifact: { id: 'artifact-1' } })
      },
    })
    await client.createArtifact('workspace/1', {
      checksumSha256: 'a'.repeat(64),
      filename: 'report.txt',
      location: { reference: 'reports/1', runtimeNodeId: 'node-1', type: 'runtime_node' },
      mediaType: 'text/plain',
      sizeBytes: 10,
      sourceArtifactRef: 'source-1',
      sourcePrincipal: { kind: 'runtime_node', runtimeNodeId: 'node-1' },
    })
    await client.setArtifactAvailability('workspace/1', 'artifact/1', 'unavailable', 1)
    await client.deleteArtifact('workspace/1', 'artifact/1', 2)

    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      '/api/v1/workspaces/workspace%2F1/artifacts',
      '/api/v1/workspaces/workspace%2F1/artifacts/artifact%2F1',
      '/api/v1/workspaces/workspace%2F1/artifacts/artifact%2F1',
    ])
    expect(requests[0]?.method).toBe('POST')
    expect(requests[1]?.headers.get('if-match')).toBe('1')
    expect(requests[2]?.headers.get('if-match')).toBe('2')
  })
})

const clientFor = (requests: Request[], body: unknown) =>
  new AgentHqApiClient({
    baseUrl: '/api',
    fetchImpl: async (input, init) => {
      requests.push(new Request(`https://test${input}`, init))
      return Response.json(body)
    },
  })

describe('Paged artifact reads', () => {
  test('pages with limit and cursor as query parameters, and answers the page', async () => {
    const requests: Request[] = []
    const client = clientFor(requests, {
      artifacts: [{ id: 'artifact-1' }],
      next: 'cursor-2',
    })
    const page = await client.listArtifactsPage('workspace-1', { before: 'cursor=1/', limit: 200 })

    const url = new URL(requests[0]?.url ?? '')
    expect(url.pathname).toBe('/api/v1/workspaces/workspace-1/artifacts')
    expect(url.searchParams.get('limit')).toBe('200')
    expect(url.searchParams.get('before')).toBe('cursor=1/')
    expect(page.next).toBe('cursor-2')
    expect(page.artifacts.map(({ id }) => id)).toEqual(['artifact-1'])
  })

  test('asks for no page parameter it was not given', async () => {
    const requests: Request[] = []
    const client = clientFor(requests, { artifacts: [] })
    await client.listArtifactsPage('workspace-1')

    expect(requests[0]?.url).toBe('https://test/api/v1/workspaces/workspace-1/artifacts')
  })

  test('reads named artifacts by a comma-joined ids parameter', async () => {
    const requests: Request[] = []
    const client = clientFor(requests, { artifacts: [{ id: 'artifact-1' }] })
    const artifacts = await client.listArtifactsByIds('workspace-1', ['artifact-1', 'artifact-2'])

    const url = new URL(requests[0]?.url ?? '')
    expect(url.pathname).toBe('/api/v1/workspaces/workspace-1/artifacts')
    expect(url.searchParams.get('ids')).toBe('artifact-1,artifact-2')
    expect(artifacts.map(({ id }) => id)).toEqual(['artifact-1'])
  })

  test('reads nothing for no ids instead of asking the server for all of them', async () => {
    const requests: Request[] = []
    const client = clientFor(requests, { artifacts: [{ id: 'artifact-1' }] })

    expect(await client.listArtifactsByIds('workspace-1', [])).toEqual([])
    expect(requests).toHaveLength(0)
  })
})

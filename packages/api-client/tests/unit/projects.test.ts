import { describe, expect, test } from 'bun:test'

import { createApiClient } from '../../src'

const project = {
  createdAt: '2026-08-30T00:00:00.000Z',
  iconKey: 'engineering',
  id: 'project-1',
  layoutRef: 'layout:work/engineering',
  lifecycleState: 'active' as const,
  name: 'Engineering',
  sortOrder: 0,
  templateKey: 'work.engineering',
  updatedAt: '2026-08-30T00:00:00.000Z',
  workspaceId: 'workspace-1',
}

const connectionLost = (): Response => {
  throw new TypeError('connection lost')
}

describe('project API client', () => {
  test('uses versioned project collection and detail contracts', async () => {
    const requests: Request[] = []
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        const request = new Request(input, init)
        requests.push(request)
        if (new URL(request.url).pathname.endsWith('/project-1')) return Response.json({ project })
        if (request.method === 'POST') return Response.json({ project }, { status: 201 })
        if (request.method === 'PATCH') return Response.json({ project })
        if (request.method === 'DELETE') return Response.json({ archived: true })
        return Response.json([project])
      },
    })

    await expect(client.listProjects('workspace-1')).resolves.toEqual([project])
    await expect(client.getProject('workspace-1', 'project-1')).resolves.toEqual({ project })
    await client.createProject('workspace-1', {
      iconKey: 'engineering',
      layoutRef: 'layout:work/engineering',
      name: 'Engineering',
      templateKey: 'work.engineering',
    })
    await client.updateProject('workspace-1', 'project/1', { name: 'Product Engineering' })
    await client.archiveProject('workspace-1', 'project/1')

    expect(requests.map((request) => [request.method, new URL(request.url).pathname])).toEqual([
      ['GET', '/api/v1/workspaces/workspace-1/projects'],
      ['GET', '/api/v1/workspaces/workspace-1/projects/project-1'],
      ['POST', '/api/v1/workspaces/workspace-1/projects'],
      ['PATCH', '/api/v1/workspaces/workspace-1/projects/project%2F1'],
      ['DELETE', '/api/v1/workspaces/workspace-1/projects/project%2F1'],
    ])
  })

  test('reorders projects through one deterministic mutation', async () => {
    let request: Request | undefined
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        request = new Request(input, init)
        return Response.json([project])
      },
    })

    await client.reorderProjects('workspace-1', ['project-2', 'project-1'])
    expect(new URL(request!.url).pathname).toBe('/api/v1/workspaces/workspace-1/projects/reorder')
    expect(request?.method).toBe('POST')
    expect(await request?.json()).toEqual({ projectIds: ['project-2', 'project-1'] })
  })

  test('promotes an archived project through one explicit revisioned call', async () => {
    let request: Request | undefined
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        request = new Request(input, init)
        return Response.json({ project })
      },
    })

    await client.restoreProject('workspace-1', 'project/1', {
      confirmed: true,
      expectedVersion: 7,
    })
    expect(new URL(request!.url).pathname).toBe(
      '/api/v1/workspaces/workspace-1/projects/project%2F1/restore'
    )
    expect(request?.method).toBe('POST')
    expect(await request?.json()).toEqual({ confirmed: true, expectedVersion: 7 })
  })
})

describe('archived project listing', () => {
  test('asks for archived rows explicitly and returns only the archived ones', async () => {
    const requests: Request[] = []
    const archived = { ...project, id: 'project-2', lifecycleState: 'archived' as const }
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json([project, archived])
      },
    })

    await expect(client.listArchivedProjects('workspace/1')).resolves.toEqual([archived])
    expect(requests.map((request) => request.method)).toEqual(['GET'])
    const url = new URL(requests[0]!.url)
    expect(url.pathname).toBe('/api/v1/workspaces/workspace%2F1/projects')
    expect(url.search).toBe('?includeArchived=true')
  })

  test('a create tried again after its answer was lost keeps its id; a refused one does not', async () => {
    const ids: (string | undefined)[] = []
    let answer = connectionLost
    const client = createApiClient({
      baseUrl: 'https://hq.example/api',
      fetchImpl: async (input, init) => {
        ids.push(((await new Request(input, init).json()) as { id?: string }).id)
        return answer()
      },
    })
    const create = () =>
      client.createProject('workspace-1', { iconKey: 'engineering', name: 'Engineering' })
    await expect(create()).rejects.toThrow()
    answer = () => Response.json({ message: 'down' }, { status: 502 })
    await expect(create()).rejects.toThrow()
    answer = () => Response.json({ message: 'no' }, { status: 400 })
    await expect(create()).rejects.toThrow()
    answer = () => Response.json({ project }, { status: 201 })
    await create()
    await create()
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(ids.slice(1, 3)).toEqual([ids[0], ids[0]])
    expect(new Set(ids).size).toBe(3)
  })
})

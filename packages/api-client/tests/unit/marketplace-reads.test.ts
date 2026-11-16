import { describe, expect, test } from 'bun:test'

import {
  AgentHqApiClient,
  ApiClientError,
  listMarketplaceInstallations,
  readMarketplaceCatalog,
} from '../../src'

const catalogId = `catalog:${'a'.repeat(64)}`

function clientAnswering(answer: (request: Request) => Response, client?: 'desktop') {
  const requests: Request[] = []
  const credentials: (RequestCredentials | undefined)[] = []
  const api = new AgentHqApiClient({
    baseUrl: '/api',
    ...(client === undefined ? {} : { client }),
    fetchImpl: async (input, init) => {
      const request = new Request(`https://adea.example${input}`, init)
      requests.push(request)
      credentials.push(init?.credentials)
      return answer(request)
    },
  })
  return { api, credentials, requests }
}

describe('marketplace reads', () => {
  test('names the known catalog and its ETag, and reads a 304 as not modified', async () => {
    const { api, credentials, requests } = clientAnswering(
      () => new Response(null, { headers: { etag: 'W/"known"' }, status: 304 })
    )
    const read = await readMarketplaceCatalog(api, 'workspace-1', {
      etag: 'W/"full"',
      knownCatalogId: catalogId,
    })
    expect(read).toEqual({ etag: 'W/"known"', notModified: true })
    expect(requests[0]?.url).toBe('https://adea.example/api/marketplace/catalog')
    expect(requests[0]?.headers.get('if-none-match')).toBe('W/"full"')
    expect(await requests[0]?.json()).toEqual({
      knownCatalogId: catalogId,
      workspaceId: 'workspace-1',
    })
    expect(credentials).toEqual(['include'])
  })

  test('unwraps a streamed envelope and returns the ETag beside the snapshot', async () => {
    const snapshot = { catalogId, releaseId: catalogId, state: 'ready' }
    const { api, credentials, requests } = clientAnswering(
      () => Response.json({ data: snapshot, meta: {} }, { headers: { etag: 'W/"x"' } }),
      'desktop'
    )
    const read = await readMarketplaceCatalog(api, 'workspace-1')
    expect(read).toEqual({ etag: 'W/"x"', notModified: false, snapshot })
    expect(requests[0]?.headers.has('if-none-match')).toBeFalse()
    expect(requests[0]?.headers.get('x-adea-client')).toBe('desktop')
    expect(credentials).toEqual(['omit'])
  })

  test('lists one installations page and keeps a failure an ApiClientError', async () => {
    const installation = {
      canonicalContentDigest: `sha256:${'b'.repeat(64)}`,
      installationId: 'ins_1',
      pluginId: 'plugin:test:p1',
      releaseId: `release:${'c'.repeat(64)}`,
      state: 'installed',
    }
    let status = 200
    const { api, requests } = clientAnswering(() =>
      status === 200
        ? Response.json({
            installations: [installation],
            installationsPage: { nextCursor: 'cur_2' },
          })
        : Response.json({ code: 'MARKETPLACE_REQUEST_REJECTED', message: 'nope' }, { status })
    )
    await expect(
      listMarketplaceInstallations(api, 'workspace-1', { cursor: 'cur_1', limit: 50 })
    ).resolves.toEqual({
      installations: [installation],
      installationsPage: { nextCursor: 'cur_2' },
    })
    expect(requests[0]?.url).toBe('https://adea.example/api/marketplace/installations/list')
    expect(await requests[0]?.json()).toEqual({
      cursor: 'cur_1',
      limit: 50,
      workspaceId: 'workspace-1',
    })

    status = 404
    const failure = await listMarketplaceInstallations(api, 'workspace-1').catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(ApiClientError)
    expect(failure).toMatchObject({ code: 'MARKETPLACE_REQUEST_REJECTED', status: 404 })
  })

  test('a malformed successful installations response is not presented as an empty library', async () => {
    const { api } = clientAnswering(() => Response.json({ data: {} }))
    await expect(listMarketplaceInstallations(api, 'workspace-1')).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      status: 502,
    })
  })
})

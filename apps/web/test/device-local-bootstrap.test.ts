import { expect, test } from 'bun:test'
import { createApiClient, type ApiWorkspaceBootstrapResponse } from '@adea-ai/api-client'
import { workspaceQueryKeys, workspaceQueryOptions } from '@adea-ai/data'
import { QueryClient } from '@tanstack/solid-query'

import { answerWorkspaceMembershipLocally } from '../src/lib/device-local-bootstrap'

const home = {
  accent: null,
  canArchive: false,
  canDelete: false,
  id: 'device-local-home',
  isPersonal: true,
  logo: { kind: 'home' as const },
  name: 'Home',
  scene: 'home' as const,
  sortOrder: 0,
  updatedAt: '2026-11-12T00:00:00.000Z',
  version: 1,
}
const localBootstrap: ApiWorkspaceBootstrapResponse = {
  activeWorkspace: home,
  principal: { temporary: true },
  sessionRotated: false,
  workspaces: [home],
}

// The hosted answer the live run saw for a signed-out guest (adea #270).
function hostedApi() {
  const requests: string[] = []
  const client = createApiClient({
    baseUrl: 'http://127.0.0.1:4791/api',
    client: 'desktop',
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
      return new Response(
        JSON.stringify({ code: 'workspace_unavailable', message: 'Workspace unavailable' }),
        { status: 403, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch,
  })
  return { client, requests }
}

/**
 * WorkspaceNavigation seeds the bootstrap the host already authorized; Agent view mounting after
 * the cache went stale (time spent in Dev view) re-reads it, as a staleTime-0 fetch does here.
 */
async function switchDevToAgent(client: ReturnType<typeof hostedApi>['client']) {
  const queryClient = new QueryClient()
  queryClient.setQueryData(workspaceQueryKeys.bootstrap, localBootstrap)
  queryClient.setQueryData(workspaceQueryKeys.list, localBootstrap.workspaces)
  const [bootstrap, list] = await Promise.all([
    queryClient.fetchQuery({ ...workspaceQueryOptions.bootstrap(client), staleTime: 0 }),
    queryClient.fetchQuery({ ...workspaceQueryOptions.list(client), staleTime: 0 }),
  ])
  return { bootstrap, list }
}

test('without the local answer, a stale re-read posts the guest bootstrap to the cloud (the #270 failure)', async () => {
  const { client, requests } = hostedApi()
  await expect(switchDevToAgent(client)).rejects.toMatchObject({
    status: 403,
    code: 'workspace_unavailable',
  })
  expect(requests).toContain('POST /api/workspaces/bootstrap')
})

test('a device-local Home answers bootstrap and the workspace list itself: no cloud request', async () => {
  const { client, requests } = hostedApi()
  const restore = answerWorkspaceMembershipLocally(client, () => localBootstrap)
  const { bootstrap, list } = await switchDevToAgent(client)
  expect(bootstrap).toEqual(localBootstrap)
  expect(list).toEqual([home])
  expect(requests).toEqual([])

  // Released (sign-in replaced the Home), the client reads Adea's workspace again.
  restore()
  expect(Object.hasOwn(client, 'bootstrapWorkspace')).toBe(false)
  expect(Object.hasOwn(client, 'listWorkspaces')).toBe(false)
  await expect(client.bootstrapWorkspace()).rejects.toMatchObject({ status: 403 })
  expect(requests).toEqual(['POST /api/workspaces/bootstrap'])
})

test('a Home that is not open yet fails locally and never falls back to the hosted route', async () => {
  const { client, requests } = hostedApi()
  answerWorkspaceMembershipLocally(client, () => undefined)
  await expect(client.bootstrapWorkspace()).rejects.toThrow('not open yet')
  await expect(client.listWorkspaces()).rejects.toThrow('not open yet')
  expect(requests).toEqual([])
})

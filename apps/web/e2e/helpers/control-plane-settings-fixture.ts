import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentHqModelConnectionsClient } from '@adea-ai/api-client/model-connections'
import { ModelMetadataUnavailable } from '@adea-ai/api-client/model-projections'
import { runtimeInventoryFixtureResponse } from './runtime-inventory-fixture'

function record(method: string, path: string, body: unknown) {
  const root = document.querySelector('#harness-root')
  const requests = JSON.parse(root?.getAttribute('data-requests') ?? '[]') as unknown[]
  requests.push({ body, method, path })
  root?.setAttribute('data-requests', JSON.stringify(requests))
}

/**
 * The desktop app's answers for the settings harness. `scoped` serves an empty model list from the
 * machine; `unavailable` answers the way a deployment without a signing key does
 * (`503 CONTROL_PLANE_UNAVAILABLE`). Each request's method, path and body are appended to
 * `data-requests` on the harness root so the spec can assert what left the page.
 */
export function controlPlaneSettingsClient(
  mode: 'scoped' | 'unavailable',
  workspaceId = 'workspace-settings-e2e'
): AgentHqApiClient {
  const client = createApiClient({
    baseUrl: '/api',
    fetchImpl: async (input, init) => {
      const url = new URL(String(input), window.location.origin)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
      record(method, url.pathname, body)
      if (mode === 'unavailable')
        return Response.json(
          { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is not configured' },
          { status: 503 }
        )
      // General reads the owner's archived workspaces (#1175). The harness keeps none, so the list is
      // empty; the request above is recorded like every other, and specs assert it by method and path.
      if (url.pathname === '/api/workspaces/archived' && method === 'GET')
        return Response.json({ workspaces: [] })
      // General also reads the workspace's archived projects; the harness keeps none either.
      if (/^\/api\/v1\/workspaces\/[^/]+\/projects$/u.test(url.pathname) && method === 'GET')
        return Response.json([])
      const runtimeInventory = await runtimeInventoryFixtureResponse(url, init?.signal ?? undefined)
      if (runtimeInventory) return runtimeInventory
      return Response.json({ code: 'NOT_FOUND' }, { status: 404 })
    },
  })
  if (mode === 'scoped') client.useMachineModelConnections(workspaceId, NO_MODELS)
  return client
}

const refuse = () => Promise.reject(new ModelMetadataUnavailable())
const NO_MODELS: AgentHqModelConnectionsClient = {
  listModelConnections: async () => ({
    availability: 'available',
    canManage: true,
    target: null,
    connections: [],
  }),
  getWorkspaceModelDefaults: async () => ({
    availability: 'available',
    canManage: true,
    defaults: null,
  }),
  setWorkspaceModelDefaults: refuse,
  resolveWorkspaceModelSelection: refuse,
  getModelSelectionFunding: refuse,
}

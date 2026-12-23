// Qualification only. No production shell, host registry, service endpoint or
// installed application config creates this port.
import type {
  LocalAgentPort,
  LocalAgentRequest,
  LocalAgentResponse,
} from '../../../packages/api-client/src/local-agent'

type PageRead =
  | { kind: 'page'; value: unknown }
  | { kind: 'unavailable' }
  | { kind: 'invalid_query' }
  | { kind: 'cancelled' }
  | { kind: 'contract_error' }
  | { kind: 'failed' }

const unavailable = (): LocalAgentResponse => ({
  handled: true,
  status: 503,
  body: { code: 'workspace_unavailable' },
})

/** @public One opt-in disposable session, bound by the caller to its signed-in reader.
 * The installed SDK checks its page schema and current read tick. The pilot has
 * no write methods, network fallback, session lookup or persisted projection.
 */
export function createRoamPilotPort(
  options: Readonly<{
    enabled: boolean
    workspaceId: string
    currentWorkspaceId: () => string | undefined
    read: (query: unknown) => Promise<PageRead>
  }>
): Pick<LocalAgentPort, 'request'> {
  const { enabled, workspaceId, currentWorkspaceId, read } = options
  const expected = `/v1/workspaces/${encodeURIComponent(workspaceId)}/roam-pilot`
  const current = () => enabled && currentWorkspaceId() === workspaceId
  return {
    async request(request: LocalAgentRequest): Promise<LocalAgentResponse> {
      if (!current()) return unavailable()
      let url: URL
      try {
        url = new URL(request.path, 'http://local.invalid')
      } catch {
        return unavailable()
      }
      if (
        request.method !== 'GET' ||
        url.origin !== 'http://local.invalid' ||
        url.username ||
        url.password ||
        url.hash ||
        url.pathname !== expected
      )
        return unavailable()

      const value = url.searchParams.get('query')
      if (value === null || value.length > 512 || Array.from(url.searchParams).length !== 1)
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      let query: unknown
      try {
        query = JSON.parse(value)
      } catch {
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      }
      const result = await read(query).catch(() => ({ kind: 'failed' as const }))
      if (!current()) return unavailable()
      if (result.kind === 'invalid_query')
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      if (result.kind !== 'page') return unavailable()
      return { handled: true, status: 200, body: result.value }
    },
  }
}

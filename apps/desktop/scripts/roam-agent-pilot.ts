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

type SessionDiscovery =
  | { kind: 'sessions'; value: unknown }
  | { kind: 'unavailable' | 'contract_error' }

const unavailable = (): LocalAgentResponse => ({
  handled: true,
  status: 503,
  body: { code: 'workspace_unavailable' },
})

/** @public One opt-in disposable workspace, bound by the caller to its signed-in reader.
 * The installed SDK checks its page schema and current read tick. The pilot has
 * no write methods, network fallback or persisted projection. Discovery is
 * separately supplied by the caller's signed-in, mapped-workspace reader.
 */
export function createRoamPilotPort(
  options: Readonly<{
    enabled: boolean
    workspaceId: string
    currentWorkspaceId: () => string | undefined
    read: (query: unknown) => Promise<PageRead>
    discover?: () => Promise<SessionDiscovery>
    readSelected?: (session: string, query: unknown) => Promise<PageRead>
  }>
): Pick<LocalAgentPort, 'request'> {
  const { enabled, workspaceId, currentWorkspaceId, read, discover, readSelected } = options
  const expected = `/v1/workspaces/${encodeURIComponent(workspaceId)}/roam-pilot`
  const discoveryPath = `${expected}/sessions`
  const selectedPath = `${expected}/session`
  const paths = new Set([expected, discoveryPath, selectedPath])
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
        !paths.has(url.pathname)
      )
        return unavailable()

      if (url.pathname === discoveryPath) {
        if (url.search || !discover) return unavailable()
        const result = await discover().catch(() => ({ kind: 'unavailable' as const }))
        if (!current() || result.kind !== 'sessions') return unavailable()
        return { handled: true, status: 200, body: result.value }
      }

      const selected = url.pathname === selectedPath
      const session = url.searchParams.get('session')
      if (selected && !readSelected) return unavailable()
      const value = url.searchParams.get('query')
      if (
        value === null ||
        value.length > 512 ||
        Array.from(url.searchParams).length !== (selected ? 2 : 1) ||
        (selected && (!session || session.length > 256))
      ) {
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      }
      let query: unknown
      try {
        query = JSON.parse(value)
      } catch {
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      }
      let readPage = read
      if (selected) {
        if (!readSelected || !session) return unavailable()
        readPage = (nextQuery) => readSelected(session, nextQuery)
      }
      const result = await readPage(query).catch(() => ({ kind: 'failed' as const }))
      if (!current()) return unavailable()
      if (result.kind === 'invalid_query')
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      if (result.kind !== 'page') return unavailable()
      return { handled: true, status: 200, body: result.value }
    },
  }
}

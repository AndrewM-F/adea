// Local-only read route. The shell owner explicitly installs a bound pilot; no
// installed application configuration or renderer request can enable it.
import type {
  LocalAgentPort,
  LocalAgentRequest,
  LocalAgentResponse,
} from '../../../../../packages/api-client/src/local-agent'
import type {
  createRoamIdentityBinding,
  LocalRoamHostBinding,
  NativeRoamPerson,
} from '../pi-device/roam-identity-binding'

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

export const roamPilotUnavailable = (): LocalAgentResponse => ({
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
    read?: (query: unknown) => Promise<PageRead>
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
      if (!current() || request.path.length > 4096) return roamPilotUnavailable()
      let url: URL
      try {
        url = new URL(request.path, 'http://local.invalid')
      } catch {
        return roamPilotUnavailable()
      }
      if (
        request.method !== 'GET' ||
        request.body !== undefined ||
        !request.path.startsWith('/') ||
        request.path.startsWith('//') ||
        request.path.split('?')[0] !== url.pathname ||
        url.origin !== 'http://local.invalid' ||
        url.username ||
        url.password ||
        url.hash ||
        !paths.has(url.pathname)
      )
        return roamPilotUnavailable()

      if (url.pathname === discoveryPath) {
        if (url.search || !discover) return roamPilotUnavailable()
        const result = await discover().catch(() => ({ kind: 'unavailable' as const }))
        if (!current() || result.kind !== 'sessions') return roamPilotUnavailable()
        return { handled: true, status: 200, body: result.value }
      }

      const selected = url.pathname === selectedPath
      const session = url.searchParams.get('session')
      if (selected ? !readSelected : !read) return roamPilotUnavailable()
      const value = url.searchParams.get('query')
      if (
        value === null ||
        url.searchParams.getAll('query').length !== 1 ||
        (selected && url.searchParams.getAll('session').length !== 1) ||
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
        if (!readSelected || !session) return roamPilotUnavailable()
        readPage = (nextQuery) => readSelected(session, nextQuery)
      }
      if (!readPage) return roamPilotUnavailable()
      const result = await readPage(query).catch(() => ({ kind: 'failed' as const }))
      if (!current()) return roamPilotUnavailable()
      if (result.kind === 'invalid_query')
        return { handled: true, status: 400, body: { code: 'invalid_request' } }
      if (result.kind !== 'page') return roamPilotUnavailable()
      return { handled: true, status: 200, body: result.value }
    },
  }
}

type Scope = LocalRoamHostBinding['scope']

/** Backend-owned workspace selection, not a renderer-supplied session or native workspace id.
 * The owner changes revision on every mapping or eligibility transition, including A→B→A.
 * The current release is read-only; this mapping cannot grant native or product authority.
 */
export type RoamPilotWorkspaceMapping = Readonly<{
  instanceId: string
  scope: Scope
  nativeWorkspaceId: string
  revision: string
}>

type NativeResult<Value> = { identity: NativeRoamPerson; value: Value } | undefined

type NativeRead<Value> = (
  port: number,
  credential: string,
  nativeWorkspaceId: string,
  signal: AbortSignal
) => Promise<NativeResult<Value>>

type BoundPilotOptions = Readonly<{
  enabled: () => boolean
  workspaceId: string
  currentScope: () => Scope | undefined
  currentMapping: () => RoamPilotWorkspaceMapping | undefined
  identity: Pick<ReturnType<typeof createRoamIdentityBinding>, 'read'>
  discover: NativeRead<SessionDiscovery>
  readSelected: (
    port: number,
    credential: string,
    nativeWorkspaceId: string,
    session: string,
    query: unknown,
    signal: AbortSignal
  ) => Promise<NativeResult<PageRead>>
}>

const sameScope = (left: Scope, right: Scope | undefined) =>
  !!right &&
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.runtimeNodeId === right.runtimeNodeId

const sameMapping = (
  before: RoamPilotWorkspaceMapping,
  after: RoamPilotWorkspaceMapping | undefined
) =>
  !!after &&
  before.instanceId === after.instanceId &&
  before.nativeWorkspaceId === after.nativeWorkspaceId &&
  before.revision === after.revision &&
  sameScope(before.scope, after.scope)

const nonempty = (value: string) =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096

/** @public Compose only an explicit local read pilot. The owner supplies the
 * current verified identity binding and mapping. The reader must be the
 * released SDK same-link read adapter (identity before and after the read).
 * There is no write, fixed-session fallback, cloud fallback or transcript store.
 */
export function createBoundRoamPilotPort(options: BoundPilotOptions) {
  const { workspaceId } = options
  let reading = false
  const current = () => options.enabled() && options.currentScope()?.workspaceId === workspaceId

  async function run<Value>(read: NativeRead<Value>): Promise<Value | undefined> {
    if (reading || !current()) return undefined
    reading = true
    const signal = AbortSignal.timeout(15_000)
    let selection: RoamPilotWorkspaceMapping | undefined
    try {
      const response = await options.identity.read(
        signal,
        async (host, credential, requestSignal) => {
          const mapping = options.currentMapping()
          if (
            !current() ||
            host.scope.workspaceId !== workspaceId ||
            !sameScope(host.scope, options.currentScope()) ||
            !mapping ||
            mapping.instanceId !== host.instanceId ||
            !sameScope(mapping.scope, host.scope) ||
            !nonempty(mapping.nativeWorkspaceId) ||
            !nonempty(mapping.revision)
          ) {
            return undefined
          }
          selection = { ...mapping, scope: { ...mapping.scope } }
          const result = await read(
            host.port,
            credential,
            selection.nativeWorkspaceId,
            requestSignal
          )
          if (
            requestSignal.aborted ||
            !current() ||
            !sameScope(selection.scope, options.currentScope()) ||
            !sameMapping(selection, options.currentMapping())
          ) {
            return undefined
          }
          return result
        }
      )
      if (
        response.kind !== 'available' ||
        signal.aborted ||
        !selection ||
        !current() ||
        !sameScope(selection.scope, options.currentScope()) ||
        !sameMapping(selection, options.currentMapping())
      ) {
        return undefined
      }
      return response.value
    } catch {
      return undefined
    } finally {
      // Keep the slot until the actual SDK request settles, even if it times out.
      reading = false
    }
  }

  return createRoamPilotPort({
    enabled: true,
    workspaceId,
    currentWorkspaceId: () => (current() ? workspaceId : undefined),
    discover: async () => (await run(options.discover)) ?? { kind: 'unavailable' },
    readSelected: async (session, query) =>
      (await run((port, credential, under, signal) =>
        options.readSelected(port, credential, under, session, query, signal)
      )) ?? { kind: 'unavailable' },
  })
}

// Inspect raw path segments before the URL parser can remove dot segments.
// An alias is reserved but never dispatched; only the exact canonical path
// can reach the identity binding. Otherwise a rejected pilot could become a
// legacy request (e.g. after normalizing a trailing parent segment).
const canonicalPilot = /^\/v1\/workspaces\/[^/?#]+\/roam-pilot(?:[/?#]|$)/

function reservedAlias(path: string): boolean {
  const stack: string[] = []
  const pathname = path
    .replace(/[\t\n\r]/g, '')
    .trim()
    .split(/[?#]/, 1)[0]!
    .replace(/^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/[^/\\]*/, '')
    .replaceAll('\\', '/')
  for (const raw of pathname.split('/')) {
    if (!raw) continue
    let segment = raw
    try {
      segment = decodeURIComponent(raw)
    } catch {
      // An invalid later segment does not unreserve a recognized namespace.
    }
    if (
      stack.length === 3 &&
      stack[0] === 'v1' &&
      stack[1] === 'workspaces' &&
      /^roam-pilot(?:[/\\?#]|$)/.test(segment)
    ) {
      return true
    }
    if (segment === '..') stack.pop()
    else if (segment !== '.') stack.push(segment)
  }
  return false
}

/** Reserved namespace: no disabled, refused or malformed pilot request may
 * fall through to a legacy operation or the hosted client.
 */
export function routeLocalRoamPilot(
  request: LocalAgentRequest,
  pilot: ReturnType<typeof createBoundRoamPilotPort> | undefined
): Promise<LocalAgentResponse> | undefined {
  if (!canonicalPilot.test(request.path)) {
    if (reservedAlias(request.path)) return Promise.resolve(roamPilotUnavailable())
    return undefined
  }
  if (!pilot) return Promise.resolve(roamPilotUnavailable())
  return pilot
    .request(request)
    .then((result) => (result.handled ? result : roamPilotUnavailable()))
    .catch(roamPilotUnavailable)
}

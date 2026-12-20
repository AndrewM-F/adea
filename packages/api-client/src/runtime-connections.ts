/** Cloud-safe projections of the public Control Plane discovery contract. */
export const runtimeConnectionDiscoveryUnknownDependencies = {
  controlPlaneReadiness: 'control_plane.runtime_connection_discovery.readiness',
  deviceOnline: 'control_plane.runtime_connection_discovery.device_online',
  sessionOperations: 'control_plane.runtime_connection_discovery.session_operations',
  transport: 'control_plane.runtime_connection_discovery.transport',
} as const

export type RuntimeConnectionUnknownField<TDependency extends string> = Readonly<{
  state: 'unknown'
  dependency: TDependency
}>

export type ApiRuntimeDeviceOnline =
  | Readonly<{ state: 'online' | 'offline' }>
  | RuntimeConnectionUnknownField<typeof runtimeConnectionDiscoveryUnknownDependencies.deviceOnline>

export function runtimeNodeDeviceOnline(
  status?: 'online' | 'offline' | 'revoked'
): ApiRuntimeDeviceOnline {
  if (status === 'online' || status === 'offline') return { state: status }
  return {
    state: 'unknown',
    dependency: runtimeConnectionDiscoveryUnknownDependencies.deviceOnline,
  }
}

export type ApiRuntimeNode = ApiRuntimeNodeConnectionsResponse['node'] &
  Readonly<{
    platform: string
    softwareVersion: string
    lastSeenAt: string | null
    /** Adea Desktop or Adea Server, from the node's trust metadata; older nodes leave it out. */
    install?: 'desktop' | 'server'
    /**
     * The machine this node is one way into. Nodes with the same key are one machine: matched by
     * the host id they sent (`host`), guessed from the same owner, OS and name for older pairings
     * (`name`), or on their own (`single`). Older servers leave it out.
     */
    machine?: ApiRuntimeNodeMachine
  }>

export type ApiRuntimeNodeMachine = Readonly<{
  key: string
  matchedBy: 'host' | 'name' | 'single'
}>

/** The machine a node reported, when it is well formed, and nothing else. */
export function runtimeNodeMachine(value: unknown): ApiRuntimeNodeMachine | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { key, matchedBy } = value as { key?: unknown; matchedBy?: unknown }
  if (typeof key !== 'string' || key.length === 0 || key.length > 200) return undefined
  if (matchedBy !== 'host' && matchedBy !== 'name' && matchedBy !== 'single') return undefined
  return { key, matchedBy }
}

/** The install kind a node put in its trust metadata at pairing, and nothing else from it. */
export function runtimeNodeInstall(metadata: unknown): ApiRuntimeNode['install'] {
  if (!metadata || typeof metadata !== 'object') return undefined
  const install = (metadata as { install?: unknown }).install
  return install === 'desktop' || install === 'server' ? install : undefined
}

export type ApiRuntimeNodesResponse = Readonly<{ nodes: readonly ApiRuntimeNode[] }>

export type ApiRuntimeConnection = Readonly<{
  id: string
  runtimeDefinitionId: string
  family: string
  connectionType: 'managed_local' | 'external_local'
  location: 'local_device'
  status: 'available' | 'degraded' | 'unavailable' | 'revoked'
  node: Readonly<{
    runtimeNodeRefId: string
    location: 'local_device'
    status: 'online' | 'offline' | 'revoked'
    health: 'online' | 'offline' | 'unknown' | 'revoked'
    deviceOnline: ApiRuntimeDeviceOnline
    observedAt: string
  }>
  connection: Readonly<{
    status: 'connected' | 'degraded' | 'unavailable' | 'disconnected' | 'expired' | 'revoked'
    health: 'healthy' | 'degraded' | 'unavailable'
    availability:
      | 'healthy'
      | 'degraded'
      | 'reconnecting'
      | 'offline'
      | 'incompatible'
      | 'revoked'
      | 'stale'
      | 'unknown'
  }>
  freshness: Readonly<{
    state: 'fresh' | 'stale' | 'expired' | 'unknown'
    observedAt: string
    expiresAt?: string
  }>
  versions: Readonly<{ adapter: string; driver: string; harness: string; protocol?: string }>
  capabilities: readonly string[]
  capabilityDetails: readonly Readonly<{
    name: string
    support: 'supported' | 'degraded' | 'unsupported'
    limitations?: readonly string[]
  }>[]
  compatibility: Readonly<{
    state:
      | 'compatible'
      | 'degraded'
      | 'untested'
      | 'incompatible'
      | 'deprecated'
      | 'revoked'
      | 'unavailable'
      | 'capability_missing'
    limitations: readonly string[]
  }>
  access: Readonly<{
    localProjectGrant: Readonly<{
      required: boolean
      state: 'not_required' | 'granted' | 'missing' | 'revoked'
    }>
    entitlement: Readonly<{ state: 'allowed' | 'denied' | 'unknown' }>
  }>
  eligibility: Readonly<{
    state: 'eligible' | 'degraded' | 'ineligible'
    reasons: readonly string[]
    degradations: readonly string[]
    remediation: readonly string[]
  }>
  /** RuntimeConnectionDiscoveryReadModel does not report transport or session operations. */
  transport: RuntimeConnectionUnknownField<
    typeof runtimeConnectionDiscoveryUnknownDependencies.transport
  >
  sessionOperations: RuntimeConnectionUnknownField<
    typeof runtimeConnectionDiscoveryUnknownDependencies.sessionOperations
  >
  observedAt: string
  limitations: readonly string[]
}>

export type ApiRuntimeNodeConnectionsResponse = Readonly<{
  node: Readonly<{
    id: string
    controlPlaneRuntimeNodeRefId: string
    kind: 'local_device'
    displayName: string
    health: 'healthy' | 'stale' | 'unknown'
    pairingState: 'paired' | 'revoked'
    lastProofAt: string | null
    deviceOnline: ApiRuntimeDeviceOnline
  }>
  /** An unavailable discovery is distinct from a successful empty inventory. */
  discovery:
    | Readonly<{ state: 'available' }>
    | Readonly<{ state: 'unavailable'; code: 'CONTROL_PLANE_UNAVAILABLE' }>
  /** A successful list request proves discovery reachability, not service readiness. */
  controlPlaneReadiness: RuntimeConnectionUnknownField<
    typeof runtimeConnectionDiscoveryUnknownDependencies.controlPlaneReadiness
  >
  connections: readonly ApiRuntimeConnection[]
  nextCursor?: string
  observedAt: string
}>

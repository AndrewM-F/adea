/** Workspace-scoped, read-only SDK discovery. No runtime or content ownership. */
import {
  runtimeConnectionDiscoveryUnknownDependencies,
  runtimeNodeDeviceOnline,
  type ApiRuntimeConnection,
  type ApiRuntimeNodeConnectionsResponse,
} from '@adea-ai/api-client'
import { EXECUTION_LOCATION_MAX_OBSERVATION_AGE_MS } from '@adea-ai/types'
import type {
  RuntimeConnectionDiscoveryReadModel,
  RuntimeConnectionListResponse,
} from '@adea-ai/sdk'
import { Data, Effect } from 'effect'
import {
  ControlPlaneProxyError,
  postControlPlane,
  readEnvelope,
  scopedAdminCredentialEffect,
  type AdminCorrelation,
  type ControlPlaneHopDependencies,
} from './control-plane-client'
import { controlPlaneFetch } from './control-plane-transport'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

type RegisteredRuntimeNode = Omit<ApiRuntimeNodeConnectionsResponse['node'], 'deviceOnline'>

/**
 * The discovery inputs. The runtime environment and the receive time are required: the Effect route
 * reads them from `RuntimeConfig` and `Clock` at the boundary, so discovery never reads
 * the process environment or `Date.now` itself.
 */
export type RuntimeDiscoveryDependencies = Omit<
  ControlPlaneHopDependencies,
  'environment' | 'now'
> &
  Readonly<{
    environment: Readonly<Record<string, string | undefined>>
    now: () => number
    /** Route authorization precedes this workspace-bound lookup. */
    readRegisteredNode: () => Promise<RegisteredRuntimeNode | null>
    /** Preserve cancellation from the caller through the SDK timeout signal. */
    requestSignal?: AbortSignal
  }>

function throwIfRequestAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function unavailable() {
  return new ControlPlaneProxyError('CONTROL_PLANE_UNAVAILABLE', 'Control Plane is unavailable')
}

/** The workspace has no registered node with this id: the 404 the route answers. */
class RuntimeNodeUnregistered extends Data.TaggedError('RuntimeNodeUnregistered')<{}> {}

/**
 * Owns registration, credential and SDK discovery in the caller's Effect scope. Native DB and
 * signing operations settle before interruption; the SDK HTTP operation receives its abort signal.
 */
export function listNodeRuntimeConnectionsEffect(
  input: Readonly<{ cursor?: string }>,
  correlation: AdminCorrelation,
  dependencies: RuntimeDiscoveryDependencies
): Effect.Effect<ApiRuntimeNodeConnectionsResponse> {
  return Effect.gen(function* () {
    throwIfRequestAborted(dependencies.requestSignal)
    const registered = yield* settledStep(() => dependencies.readRegisteredNode()).pipe(
      Effect.catchDefect((cause) =>
        cause instanceof ControlPlaneProxyError && cause.code === 'workspace_unavailable'
          ? Effect.fail(new RuntimeNodeUnregistered())
          : Effect.die(cause)
      )
    )
    if (!registered) return yield* Effect.fail(new RuntimeNodeUnregistered())
    // Explicit projection: never forward public keys, trust metadata or future native fields.
    const node = {
      id: registered.id,
      controlPlaneRuntimeNodeRefId: registered.controlPlaneRuntimeNodeRefId,
      kind: registered.kind,
      displayName: registered.displayName,
      health: registered.health,
      pairingState: registered.pairingState,
      lastProofAt: registered.lastProofAt,
      deviceOnline: runtimeNodeDeviceOnline(),
    }
    const controlPlaneReadiness = {
      state: 'unknown',
      dependency: runtimeConnectionDiscoveryUnknownDependencies.controlPlaneReadiness,
    } as const
    const now = dependencies.now()
    const observedAt = new Date(now).toISOString()
    return yield* Effect.gen(function* () {
      throwIfRequestAborted(dependencies.requestSignal)
      const credential = yield* scopedAdminCredentialEffect(['runtime:read'], dependencies)
      const operation = 'runtime-connection.list'
      // The SDK owns one native HTTP operation. Its timeout, request cancellation and
      // owning fiber share the same abort signal, so interruption reaches the transport.
      const data = (yield* Effect.promise((signal) => {
        const requestSignal = dependencies.requestSignal
          ? AbortSignal.any([dependencies.requestSignal, signal])
          : signal
        const fetchWithRequestSignal = ((requestInfo: RequestInfo | URL, init?: RequestInit) => {
          throwIfRequestAborted(requestSignal)
          const combined = init?.signal
            ? AbortSignal.any([requestSignal, init.signal])
            : requestSignal
          return (dependencies.fetch ?? controlPlaneFetch())(requestInfo, {
            ...init,
            signal: combined,
          })
        }) as typeof fetch
        // postControlPlane validates this exact operation with the pinned public SDK.
        return postControlPlane(
          credential,
          '/v1/runtime-connections/list',
          readEnvelope(
            credential,
            correlation,
            operation,
            {
              limit: 100,
              runtimeNodeRefId: node.controlPlaneRuntimeNodeRefId,
              ...(input.cursor ? { cursor: input.cursor } : {}),
            },
            now
          ),
          { ...dependencies, fetch: fetchWithRequestSignal },
          operation
        )
      })) as RuntimeConnectionListResponse['data']
      // A fetch implementation can resolve at the same time cancellation
      // arrives. Do not project that raced response into the caller's cache.
      throwIfRequestAborted(dependencies.requestSignal)
      const identities = new Set<string>()
      const connections = data.runtimeConnections.map((model): ApiRuntimeConnection => {
        if (
          !model.node ||
          model.node.runtimeNodeRefId !== node.controlPlaneRuntimeNodeRefId ||
          model.node.location !== node.kind ||
          identities.has(model.runtimeConnectionId)
        )
          throw unavailable()
        identities.add(model.runtimeConnectionId)
        return {
          id: model.runtimeConnectionId,
          runtimeDefinitionId: model.runtimeDefinitionId,
          family: model.family,
          connectionType: model.connectionType,
          location: node.kind,
          status: model.status,
          node: {
            runtimeNodeRefId: model.node.runtimeNodeRefId,
            location: node.kind,
            status: model.node.status,
            health: model.node.health,
            deviceOnline: runtimeNodeDeviceOnline(model.node.status),
            observedAt: model.node.observedAt,
          },
          connection: {
            status: model.connection.status,
            health: model.connection.health,
            availability: model.connection.availability,
          },
          freshness: effectiveFreshness(model.freshness, now, model.observedAt),
          versions: {
            adapter: model.versions.adapter,
            driver: model.versions.driver,
            harness: model.versions.harness,
            ...(model.versions.protocol ? { protocol: model.versions.protocol } : {}),
          },
          capabilities: model.capabilities,
          capabilityDetails: model.capabilityDetails.map((detail) => ({
            name: detail.name,
            support: detail.support,
            ...(detail.limitations ? { limitations: detail.limitations } : {}),
          })),
          compatibility: {
            state: model.compatibility.state,
            limitations: model.compatibility.limitations,
          },
          access: {
            localProjectGrant: {
              required: model.access.localProjectGrant.required,
              state: model.access.localProjectGrant.state,
            },
            entitlement: { state: model.access.entitlement.state },
          },
          eligibility: {
            state: model.eligibility.state,
            reasons: model.eligibility.reasons,
            degradations: model.eligibility.degradations,
            remediation: model.eligibility.remediation.map((item) => item.code),
          },
          transport: {
            state: 'unknown',
            dependency: runtimeConnectionDiscoveryUnknownDependencies.transport,
          },
          sessionOperations: {
            state: 'unknown',
            dependency: runtimeConnectionDiscoveryUnknownDependencies.sessionOperations,
          },
          observedAt: model.observedAt,
          limitations: model.limitations,
        }
      })
      return {
        node,
        observedAt,
        discovery: { state: 'available' as const },
        controlPlaneReadiness,
        connections,
        ...(data.page.nextCursor ? { nextCursor: data.page.nextCursor } : {}),
      }
    }).pipe(
      Effect.catchDefect((error) =>
        Effect.sync(() => {
          throwIfRequestAborted(dependencies.requestSignal)
          if (!(error instanceof ControlPlaneProxyError)) throw error
          return {
            node,
            observedAt,
            discovery: {
              state: 'unavailable' as const,
              code: 'CONTROL_PLANE_UNAVAILABLE' as const,
            },
            controlPlaneReadiness,
            connections: [],
          }
        })
      )
    )
  }).pipe(
    Effect.catch(() =>
      Effect.die(new ControlPlaneProxyError('workspace_unavailable', 'Workspace unavailable', 404))
    )
  )
}

/** Lists one node's runtime connections; the native Promise compatibility boundary. */
export function listNodeRuntimeConnections(
  input: Readonly<{ cursor?: string }>,
  correlation: AdminCorrelation,
  dependencies: RuntimeDiscoveryDependencies
): Promise<ApiRuntimeNodeConnectionsResponse> {
  return runEffectPromise(listNodeRuntimeConnectionsEffect(input, correlation, dependencies))
}

function effectiveFreshness(
  freshness: RuntimeConnectionDiscoveryReadModel['freshness'],
  now: number,
  modelObservedAt: string
): ApiRuntimeConnection['freshness'] {
  const observedAt = Date.parse(freshness.observedAt)
  const modelAt = Date.parse(modelObservedAt)
  const expiresAt = freshness.expiresAt ? Date.parse(freshness.expiresAt) : undefined
  let state = freshness.state
  if (observedAt > now || modelAt > now || (expiresAt !== undefined && expiresAt < observedAt))
    state = 'unknown'
  else if (expiresAt !== undefined && expiresAt <= now) state = 'expired'
  else if (
    state === 'fresh' &&
    now - Math.min(observedAt, modelAt) > EXECUTION_LOCATION_MAX_OBSERVATION_AGE_MS
  )
    state = 'stale'
  return {
    state,
    observedAt: freshness.observedAt,
    ...(freshness.expiresAt ? { expiresAt: freshness.expiresAt } : {}),
  }
}

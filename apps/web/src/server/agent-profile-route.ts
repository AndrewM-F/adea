import { Effect } from 'effect'
import type { ApiAgentProfileInput, ApiAgentResponse } from '@adea-ai/api-client'
import type { AgentHqDatabase } from '@adea-ai/db'
import type { AgentSummary, UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { settledStep } from './effect/boundary'
import {
  routeFailureResponse,
  type WorkspaceRouteFailure,
  WorkspaceRouteForbidden,
  WorkspaceRouteGuardRefused,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteJsonFailure,
  WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/error-catalogue'
import { RequestDatabase, requestDatabaseClient } from './effect/database'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
import { ControlPlaneProxyError } from './control-plane-client'
import { admitAgentProfilePin } from './agent-profile-pin'
import { parseAgentProfileChange } from './agent-profile-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'

type AgentProfileRouteDependencies = Readonly<{
  /** Desktop-origin guard; a rejection response short-circuits the route. */
  guard(request: Request, environment: RuntimeEnvironment): Response | null | undefined
  resolvePrincipal(
    request: Request,
    options: Readonly<{ database: AgentHqDatabase; environment: RuntimeEnvironment }>
  ): Promise<WorkspacePrincipalResolution | null>
  authorize(
    principal: UserPrincipalRef,
    permission: WorkspacePermission,
    workspaceId: string,
    options: Readonly<{ database: AgentHqDatabase }>
  ): Promise<boolean>
  json(
    payload: unknown,
    resolution: WorkspacePrincipalResolution,
    request: Request,
    init?: ResponseInit
  ): Response
  read(
    database: AgentHqDatabase,
    workspaceId: string,
    agentId: string,
    principal: UserPrincipalRef
  ): Promise<AgentSummary | null>
  persist(
    database: AgentHqDatabase,
    workspaceId: string,
    agentId: string,
    principal: UserPrincipalRef,
    input: ApiAgentProfileInput
  ): Promise<AgentSummary>
}>

type AgentProfileError = WorkspaceRouteFailure

const PROFILE_CONFLICT_MESSAGE = 'Agent profile changed; refresh and retry'

/**
 * The profile change as an Effect program. It reads the request's database through
 * {@link RequestDatabase} only after the workspace authorization, so the route provides that service
 * (`provideRequestDatabase`) and runs the program with {@link agentProfileMapping}.
 */
export function agentProfileChange(
  request: Request,
  workspaceId: string,
  agentId: string,
  dependencies: AgentProfileRouteDependencies
): Effect.Effect<Response, AgentProfileError, RequestDatabase | RuntimeConfig> {
  return Effect.gen(function* () {
    const { environment } = yield* RuntimeConfig
    const refused = dependencies.guard(request, environment)
    if (refused) return yield* Effect.fail(new WorkspaceRouteGuardRefused({ response: refused }))
    const database = yield* requestDatabaseClient
    const resolution = yield* settledStep(() =>
      dependencies.resolvePrincipal(request, { database, environment })
    )
    if (!resolution) return yield* Effect.fail(new WorkspaceRouteUnauthenticated())
    const canRead = yield* Effect.promise(() =>
      dependencies.authorize(resolution.principal, 'workspace.read', workspaceId, { database })
    )
    if (!canRead) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const canUpdate = yield* Effect.promise(() =>
      dependencies.authorize(resolution.principal, 'workspace.update', workspaceId, { database })
    )
    if (!canUpdate) return yield* Effect.fail(new WorkspaceRouteForbidden())
    const agent = yield* Effect.promise(() =>
      dependencies.read(database, workspaceId, agentId, resolution.principal)
    )
    if (!agent) return yield* Effect.fail(new WorkspaceRouteUnavailable())
    const declaredSize = Number(request.headers.get('content-length') ?? 0)
    if (declaredSize > 4096) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    const input = yield* Effect.tryPromise({
      try: async () => {
        const text = await request.text()
        return text.length <= 4096 ? parseAgentProfileChange(JSON.parse(text)) : null
      },
      catch: () => new WorkspaceRouteInvalidRequest(),
    })
    if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
    if ((agent.profile.revision ?? 0) !== input.expectedRevision)
      return yield* Effect.fail(
        new WorkspaceRouteJsonFailure({
          status: 409,
          body: { code: 'AGENT_PROFILE_CONFLICT', message: PROFILE_CONFLICT_MESSAGE },
          cors: true,
        })
      )
    return yield* Effect.tryPromise({
      try: async () => {
        admitAgentProfilePin(input)
        const payload: ApiAgentResponse = {
          agent: await dependencies.persist(
            database,
            workspaceId,
            agentId,
            resolution.principal,
            input
          ),
        }
        return dependencies.json(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      },
      catch: (error) => {
        if (error instanceof ControlPlaneProxyError)
          return new WorkspaceRouteJsonFailure({
            status: error.status,
            body: { code: error.code, message: error.message },
            cors: true,
          })
        if (error instanceof Error && error.name === 'AgentProfileConflictError')
          return new WorkspaceRouteJsonFailure({
            status: 409,
            body: { code: 'AGENT_PROFILE_CONFLICT', message: PROFILE_CONFLICT_MESSAGE },
            cors: true,
          })
        return new WorkspaceRouteUnavailable()
      },
    })
  })
}

/** Maps each route failure to the shared catalogue's answer, for `runWriteRequest`. */
export function agentProfileMapping(request: Request): (error: AgentProfileError) => Response {
  return (error: AgentProfileError): Response => routeFailureResponse(error, request)
}

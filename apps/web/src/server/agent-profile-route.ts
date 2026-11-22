import { Data, Effect } from 'effect'
import type { ApiAgentProfileInput, ApiAgentResponse } from '@adea-ai/api-client'
import type { AgentHqDatabase } from '@adea-ai/db'
import type { AgentSummary, UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { settledStep } from './effect/boundary'
import { RequestDatabase } from './effect/database'
import { ControlPlaneProxyError } from './control-plane-client'
import { admitAgentProfilePin } from './agent-profile-pin'
import { parseAgentProfileChange } from './agent-profile-request'
import type { WorkspacePrincipalResolution } from './workspace-principal'

type AgentProfileRouteDependencies = Readonly<{
  /** Desktop-origin guard; a rejection response short-circuits the route. */
  guard(request: Request): Response | null | undefined
  resolvePrincipal(request: Request): Promise<WorkspacePrincipalResolution | null>
  authorize(
    principal: UserPrincipalRef,
    permission: WorkspacePermission,
    workspaceId: string
  ): Promise<boolean>
  json(
    payload: unknown,
    resolution: WorkspacePrincipalResolution,
    request: Request,
    init?: ResponseInit
  ): Response
  unavailable(request: Request, status?: number): Response
  invalid(request: Request): Response
  failure(request: Request, code: string, message: string, status: number): Response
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

/** The route's own failures on the Effect request boundary; each maps to the dependency's response. */
class AgentProfileGuardRefused extends Data.TaggedError('AgentProfileGuardRefused')<{
  readonly response: Response
}> {}
class AgentProfileUnauthenticated extends Data.TaggedError('AgentProfileUnauthenticated')<{}> {}
class AgentProfileUnavailable extends Data.TaggedError('AgentProfileUnavailable')<{
  readonly status: number
}> {}
class AgentProfileInvalid extends Data.TaggedError('AgentProfileInvalid')<{}> {}
class AgentProfileFailure extends Data.TaggedError('AgentProfileFailure')<{
  readonly code: string
  readonly message: string
  readonly status: number
}> {}

type AgentProfileError =
  | AgentProfileGuardRefused
  | AgentProfileUnauthenticated
  | AgentProfileUnavailable
  | AgentProfileInvalid
  | AgentProfileFailure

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
): Effect.Effect<Response, AgentProfileError, RequestDatabase> {
  return Effect.gen(function* () {
    const refused = dependencies.guard(request)
    if (refused) return yield* Effect.fail(new AgentProfileGuardRefused({ response: refused }))
    const resolution = yield* settledStep(() => dependencies.resolvePrincipal(request))
    if (!resolution) return yield* Effect.fail(new AgentProfileUnauthenticated())
    const canRead = yield* Effect.promise(() =>
      dependencies.authorize(resolution.principal, 'workspace.read', workspaceId)
    )
    if (!canRead) return yield* Effect.fail(new AgentProfileUnavailable({ status: 404 }))
    const canUpdate = yield* Effect.promise(() =>
      dependencies.authorize(resolution.principal, 'workspace.update', workspaceId)
    )
    if (!canUpdate) return yield* Effect.fail(new AgentProfileUnavailable({ status: 403 }))
    const database = yield* (yield* RequestDatabase).client
    const agent = yield* Effect.promise(() =>
      dependencies.read(database, workspaceId, agentId, resolution.principal)
    )
    if (!agent) return yield* Effect.fail(new AgentProfileUnavailable({ status: 404 }))
    const declaredSize = Number(request.headers.get('content-length') ?? 0)
    if (declaredSize > 4096) return yield* Effect.fail(new AgentProfileInvalid())
    const input = yield* Effect.tryPromise({
      try: async () => {
        const text = await request.text()
        return text.length <= 4096 ? parseAgentProfileChange(JSON.parse(text)) : null
      },
      catch: () => new AgentProfileInvalid(),
    })
    if (!input) return yield* Effect.fail(new AgentProfileInvalid())
    if ((agent.profile.revision ?? 0) !== input.expectedRevision)
      return yield* Effect.fail(
        new AgentProfileFailure({
          code: 'AGENT_PROFILE_CONFLICT',
          message: PROFILE_CONFLICT_MESSAGE,
          status: 409,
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
          return new AgentProfileFailure({
            code: error.code,
            message: error.message,
            status: error.status,
          })
        if (error instanceof Error && error.name === 'AgentProfileConflictError')
          return new AgentProfileFailure({
            code: 'AGENT_PROFILE_CONFLICT',
            message: PROFILE_CONFLICT_MESSAGE,
            status: 409,
          })
        return new AgentProfileUnavailable({ status: 404 })
      },
    })
  })
}

/** Maps each route failure to the dependency's response, for `runWriteRequest`. */
export function agentProfileMapping(
  request: Request,
  dependencies: AgentProfileRouteDependencies
): (error: AgentProfileError) => Response {
  return (error: AgentProfileError): Response => {
    // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
    switch (error._tag) {
      case 'AgentProfileGuardRefused':
        return error.response
      case 'AgentProfileUnauthenticated':
        return dependencies.unavailable(request, 401)
      case 'AgentProfileUnavailable':
        return dependencies.unavailable(request, error.status)
      case 'AgentProfileInvalid':
        return dependencies.invalid(request)
      case 'AgentProfileFailure':
        return dependencies.failure(request, error.code, error.message, error.status)
    }
  }
}

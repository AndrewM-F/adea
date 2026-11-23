import { parseProjectId } from '@adea-ai/types'
import type { WorkspaceRouteFailure } from './effect/workspace-route'
import type { RequestAuthority } from './effect/request-authority'
import type { RequestServices } from './effect/services'
import { provideRequestDatabase } from './database'
import { WorkspaceRouteProjectConflict } from './effect/error-catalogue'
import { RequestDatabase } from './effect/database'
import type {
  ApiProjectCreateInput,
  ApiProjectResponse,
  ApiProjectDeleteResponse,
  ApiProjectMembersResponse,
  ApiProjectMemberRemoveResponse,
  ApiProjectMemberResponse,
} from '@adea-ai/api-client'
import {
  isProjectId,
  isProjectSourceKind,
  getProjectForUser,
  listProjectMembersForUser,
  isProjectMemberRole,
  isProjectVisibility,
} from '@adea-ai/db'
import { Clock, Effect } from 'effect'
import { runRequestStep } from './effect/boundary'
import { BackgroundWork } from './effect/services'
import { RuntimeConfig } from './effect/runtime-config'
import {
  admitPathId,
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  workspaceRouteCommandStep,
} from './effect/workspace-route'
import { initializeControlPlaneProjectState } from './control-plane-project-state'
import { controlPlaneScopeResolver } from './control-plane-scope'
import {
  applicationManagementOperations,
  requestManagementOperations,
} from './management-composition'
import { workspaceJsonResponse } from './workspace-response'
import { readJsonRequest } from './bounded-request-body'
import { isUuid } from './sharing-request'

type Context = { params: { projectId: string; workspaceId: string } }
type Params = Readonly<{ projectId: string; userId: string; workspaceId: string }>

export function projectCreateProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestServices> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const candidate = body as Record<string, unknown>
      if (candidate.id !== undefined && !isProjectId(candidate.id)) {
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      if (candidate.sourceKind !== undefined && !isProjectSourceKind(candidate.sourceKind)) {
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      const input: ApiProjectCreateInput = {
        iconKey: typeof candidate.iconKey === 'string' ? candidate.iconKey.trim() : '',
        name: typeof candidate.name === 'string' ? candidate.name.trim() : '',
        ...(isProjectId(candidate.id) ? { id: candidate.id.toLowerCase() } : {}),
        ...(isProjectSourceKind(candidate.sourceKind) ? { sourceKind: candidate.sourceKind } : {}),
      }
      if (!input.name || input.name.length > 80 || !input.iconKey || input.iconKey.length > 80) {
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      const background = yield* BackgroundWork
      const requestDatabase = yield* RequestDatabase
      const client = yield* requestDatabase.client
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations({ database: () => client }).projectCreate({
          iconKey: input.iconKey,
          ...(input.id ? { id: input.id } : {}),
          name: input.name,
          principal: resolution.principal,
          ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'conflict')
          return yield* Effect.fail(new WorkspaceRouteProjectConflict())
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project creation failed'))
      }
      const payload: ApiProjectResponse = { project: outcome.value }
      // Preserve the project-state contract without delaying or failing project creation.
      const projectId = payload.project.id
      // Owned by the request's BackgroundWork: kept alive by waitUntil, and a failure is logged as
      // background_task_failure instead of being dropped. The step opens its own request scope,
      // since the handler's scope closes before it runs.
      const config = yield* RuntimeConfig
      const now = yield* Clock.currentTimeMillis
      yield* background.run(
        'control-plane-project-state',
        Effect.promise(() =>
          runRequestStep(() =>
            initializeControlPlaneProjectState(
              controlPlaneScopeResolver(workspaceId, projectId, Effect.succeed(client)),
              {
                environment: config.environment,
                now: () => now,
              }
            )
          )
        )
      )
      return workspaceJsonResponse(payload, resolution, request, { status: 201 })
    })
  )
}

export function projectDetailProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  const { projectId, workspaceId } = params

  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
      yield* admitPathId(parseProjectId, projectId)
      const database = yield* RequestDatabase
      const project = yield* database.use((db) =>
        getProjectForUser(db, workspaceId, projectId, resolution.principal)
      )
      if (!project) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const payload: ApiProjectResponse = { project }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

export function projectUpdateProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  const { projectId, workspaceId } = params

  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* resolveWorkspaceRoutePrincipal(request)
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectArchive({
          principal: resolution.principal,
          projectId,
          workspaceId,
        })
      )
      if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      return workspaceJsonResponse({ archived: true as const }, resolution, request)
    })
  )
}

export function projectDeleteProgram(
  request: Request,
  { params }: Context
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  const { projectId, workspaceId } = params

  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* resolveWorkspaceRoutePrincipal(request)
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectDelete({
          principal: resolution.principal,
          projectId,
          workspaceId,
        })
      )
      if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const payload: ApiProjectDeleteResponse = { deleted: true }
      return workspaceJsonResponse(payload, resolution, request)
    })
  )
}

export function projectMemberListProgram(
  request: Request,
  workspaceId: string,
  projectId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId, true)
      yield* admitPathId(parseProjectId, projectId)
      yield* admitPathId(parseProjectId, projectId)
      if (!isUuid(projectId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      return yield* workspaceRouteCommandStep(resolution, async () => {
        const payload: ApiProjectMembersResponse = {
          members: await listProjectMembersForUser(
            database,
            workspaceId,
            projectId,
            resolution.principal
          ),
        }
        return workspaceJsonResponse(payload, resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    })
  )
}

/** Owners and admins (`membership.manage`) list people on a project and set their role. */
const authorized = (request: Request, params: Params) =>
  Effect.gen(function* () {
    yield* guardWorkspaceRoute(request)
    const resolution = yield* resolveWorkspaceRoutePrincipal(request)
    if (!isUuid(params.projectId) || !isUuid(params.userId))
      return yield* Effect.fail(new WorkspaceRouteUnavailable())
    return resolution
  })

export function projectMemberSetProgram(
  request: Request,
  params: Params
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* authorized(request, params)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const fields = body as Record<string, unknown>
      const role = fields.role
      if (
        !fields ||
        typeof fields !== 'object' ||
        Object.keys(fields).length !== 1 ||
        !isProjectMemberRole(role)
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectMemberSet({
          principal: resolution.principal,
          projectId: params.projectId,
          role,
          userId: params.userId,
          workspaceId: params.workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project member update failed'))
      }
      const payload: ApiProjectMemberResponse = { member: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    })
  )
}

export function projectMemberRemoveProgram(
  request: Request,
  params: Params
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* authorized(request, params)
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectMemberRemove({
          principal: resolution.principal,
          projectId: params.projectId,
          userId: params.userId,
          workspaceId: params.workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project member removal failed'))
      }
      const payload: ApiProjectMemberRemoveResponse = { removed: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    })
  )
}

export function projectVisibilityProgram(
  request: Request,
  workspaceId: string,
  projectId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      yield* guardWorkspaceRoute(request)
      const resolution = yield* resolveWorkspaceRoutePrincipal(request)
      if (!isUuid(projectId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const fields = body as Record<string, unknown>
      const visibility = fields.visibility
      if (
        !fields ||
        typeof fields !== 'object' ||
        Object.keys(fields).length !== 1 ||
        !isProjectVisibility(visibility)
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectVisibilitySet({
          principal: resolution.principal,
          projectId,
          visibility,
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project visibility update failed'))
      }
      const payload: ApiProjectResponse = { project: outcome.value }
      return workspaceJsonResponse(payload, resolution, request)
    })
  )
}

export function projectReorderProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      const body = yield* Effect.tryPromise({
        try: () => readJsonRequest(request),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      const projectIds = (body as Record<string, unknown>).projectIds
      if (
        !Array.isArray(projectIds) ||
        projectIds.some((id) => typeof id !== 'string' || !id.trim())
      ) {
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      const operations = yield* requestManagementOperations
      const outcome = yield* Effect.promise(() =>
        operations.projectReorder({
          principal: resolution.principal,
          projectIds,
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'stale_revision')
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      }
      return workspaceJsonResponse(outcome.value, resolution, request)
    })
  )
}

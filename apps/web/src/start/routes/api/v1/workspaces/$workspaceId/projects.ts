import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../server/request-scope'
import type { ApiProjectCreateInput, ApiProjectResponse } from '@adea-ai/api-client'
import { isProjectId, isProjectSourceKind } from '@adea-ai/db'
import { Effect } from 'effect'

import { applicationDatabase } from '../../../../../../server/database'
import { runAfterResponse } from '../../../../../../server/background-task'
import { runWriteRequest } from '../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../server/effect/workspace-route'
import { initializeControlPlaneProjectState } from '../../../../../../server/control-plane-project-state'
import { controlPlaneScopeResolver } from '../../../../../../server/control-plane-scope'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { applicationManagementOperations } from '../../../../../../server/management-composition'
import {
  projectAgentRouteMapping,
  ProjectConflict,
} from '../../../../../../server/project-agent-request'
import { projectListGet } from '../../../../../../server/project-list-handler'
import { authorizeWorkspace } from '../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../../server/workspace-principal'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../server/bounded-request-body'

async function get(request: Request, { params }: { params: { workspaceId: string } }) {
  const { workspaceId } = await params
  return projectListGet(request, workspaceId, {
    authorize: async (principal, permission, id) =>
      (await authorizeWorkspace(principal, permission, id)).allowed,
    database: applicationDatabase,
    resolvePrincipal: resolveWorkspacePrincipal,
  })
}

async function post(request: Request, { params }: { params: { workspaceId: string } }) {
  const { workspaceId } = await params
  return runWriteRequest(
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
      const outcome = yield* Effect.promise(() =>
        applicationManagementOperations().projectCreate({
          iconKey: input.iconKey,
          ...(input.id ? { id: input.id } : {}),
          name: input.name,
          principal: resolution.principal,
          ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
          workspaceId,
        })
      )
      if (!outcome.ok) {
        if (outcome.failure.code === 'conflict') return yield* Effect.fail(new ProjectConflict())
        if (outcome.failure.code === 'unavailable' || outcome.failure.code === 'forbidden')
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return yield* Effect.die(new Error('Project creation failed'))
      }
      const payload: ApiProjectResponse = { project: outcome.value }
      // Preserve the project-state contract without delaying or failing project creation.
      const projectId = payload.project.id
      runAfterResponse(() =>
        withRequestScope(() =>
          initializeControlPlaneProjectState(controlPlaneScopeResolver(workspaceId, projectId))
        )
      )
      return workspaceJsonResponse(payload, resolution, request, { status: 201 })
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      POST: ({ request, params }) => withRequestScope(() => post(request, { params })),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})

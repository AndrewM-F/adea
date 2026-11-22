import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../server/request-scope'
import type { ApiProjectResponse } from '@adea-ai/api-client'
import { getProjectForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  guardWorkspaceRoute,
  resolveWorkspaceRoutePrincipal,
  WorkspaceRouteUnavailable,
} from '../../../../../../../server/effect/workspace-route'
import { applicationManagementOperations } from '../../../../../../../server/management-composition'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { updateProjectRequest } from '../../../../../../../server/project-management-request'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'

type Context = { params: { projectId: string; workspaceId: string } }

function get(request: Request, { params }: Context) {
  const { projectId, workspaceId } = params
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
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
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

/** Soft-archive: the project leaves the active listing; the restore flow brings it back. */
function remove(request: Request, { params }: Context) {
  const { projectId, workspaceId } = params
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        yield* guardWorkspaceRoute(request)
        const resolution = yield* resolveWorkspaceRoutePrincipal(request)
        const outcome = yield* Effect.promise(() =>
          applicationManagementOperations().projectArchive({
            principal: resolution.principal,
            projectId,
            workspaceId,
          })
        )
        if (!outcome.ok) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        return workspaceJsonResponse({ archived: true as const }, resolution, request)
      })
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/$projectId')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, { params })),
      PATCH: ({ request, params }) =>
        withRequestScope(() => updateProjectRequest(request, { params })),
      DELETE: ({ request, params }) => withRequestScope(() => remove(request, { params })),
      OPTIONS: ({ request }) => withRequestScope(() => options(request)),
    },
  },
})

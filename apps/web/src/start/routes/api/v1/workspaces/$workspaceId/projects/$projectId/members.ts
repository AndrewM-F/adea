import { createFileRoute } from '@tanstack/solid-router'
import type { ApiProjectMembersResponse } from '@adea-ai/api-client'
import { listProjectMembersForUser } from '@adea-ai/db'
import { Effect } from 'effect'

import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteUnavailable,
  workspaceRouteCommandStep,
} from '../../../../../../../../server/effect/workspace-route'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { projectAgentRouteMapping } from '../../../../../../../../server/project-agent-request'
import { isUuid, sharingErrorResponse } from '../../../../../../../../server/sharing-request'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
} from '../../../../../../../../server/workspace-response'

/** A project's member list, readable by anyone who can see the project. */
function get(request: Request, workspaceId: string, projectId: string) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId, true)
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
    ),
    {
      request,
      mapping: projectAgentRouteMapping(request, (cause, resolution) =>
        sharingErrorResponse(cause, resolution, request)
      ),
    }
  )
}

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/projects/$projectId/members')(
  {
    server: {
      handlers: {
        GET: ({ request, params }) =>
          params?.workspaceId && params.projectId
            ? withRequestScope(() => get(request, params.workspaceId, params.projectId))
            : workspaceInvalidRequestResponse(request),
        OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
      },
    },
  }
)

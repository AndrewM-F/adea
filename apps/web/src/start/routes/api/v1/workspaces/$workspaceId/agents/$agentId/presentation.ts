import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import type { ApiAgentResponse } from '@adea-ai/api-client'
import { AgentRevisionConflictError, updateAgentPresentation } from '@adea-ai/db'
import { Effect } from 'effect'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import { RequestDatabase } from '../../../../../../../../server/effect/database'
import { parseAgentPresentationChange } from '../../../../../../../../server/agent-edit-request'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../../../server/effect/workspace-route'
import {
  AgentRevisionConflict,
  projectAgentRouteMapping,
} from '../../../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'
import { readJsonRequest } from '../../../../../../../../server/bounded-request-body'

function patch(
  request: Request,
  { agentId, workspaceId }: { agentId: string; workspaceId: string }
) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const input = yield* Effect.tryPromise({
          try: async () => {
            if (Number(request.headers.get('content-length') ?? 0) > 16_384) return null
            return parseAgentPresentationChange(await readJsonRequest(request))
          },
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        return yield* Effect.tryPromise({
          try: async () => {
            const payload: ApiAgentResponse = {
              agent: await updateAgentPresentation(
                database,
                workspaceId,
                agentId,
                resolution.principal,
                input
              ),
            }
            return workspaceJsonResponse(payload, resolution, request)
          },
          catch: (error) =>
            error instanceof AgentRevisionConflictError
              ? new AgentRevisionConflict()
              : new WorkspaceRouteUnavailable(),
        })
      })
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/agents/$agentId/presentation'
)({
  server: {
    handlers: {
      PATCH: ({ request, params }) => withRequestScope(() => patch(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

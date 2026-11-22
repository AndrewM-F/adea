import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../server/request-scope'
import type { ApiAgentCreateInput, ApiAgentResponse } from '@adea-ai/api-client'
import { createAgent, listAgentsForUser } from '@adea-ai/db'
import { Effect } from 'effect'
import { provideRequestDatabase } from '../../../../../../server/database'
import { RequestDatabase } from '../../../../../../server/effect/database'
import { isAgentProfilePin } from '../../../../../../server/agent-profile-request'
import { admitAgentProfilePin } from '../../../../../../server/agent-profile-pin'
import { withAgentProfileAvailability } from '../../../../../../server/agent-profile-availability'
import { ControlPlaneProxyError } from '../../../../../../server/control-plane-client'
import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from '../../../../../../server/effect/workspace-route'
import {
  AgentCreateRefused,
  projectAgentRouteMapping,
} from '../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../server/workspace-response'

function get(request: Request, workspaceId: string) {
  return runRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
        const database = yield* RequestDatabase
        const agents = yield* database.use((db) =>
          listAgentsForUser(db, workspaceId, resolution.principal)
        )
        return workspaceJsonResponse(withAgentProfileAvailability(agents), resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function post(request: Request, workspaceId: string) {
  return runWriteRequest(
    provideRequestDatabase(
      Effect.gen(function* () {
        const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
        const input = yield* Effect.tryPromise({
          try: async () => {
            if (Number(request.headers.get('content-length') ?? 0) > 65_536) throw new RangeError()
            const body = await request.text()
            if (body.length > 65_536) throw new RangeError()
            return JSON.parse(body) as ApiAgentCreateInput
          },
          catch: () => new WorkspaceRouteInvalidRequest(),
        })
        if (
          !input ||
          typeof input.name !== 'string' ||
          !input.name.trim() ||
          !isAgentProfilePin(input) ||
          Object.keys(input).some(
            (key) =>
              ![
                'name',
                'profileId',
                'profileVersion',
                'avatarRef',
                'characterRef',
                'presentationMetadata',
                'roleSummary',
                'projectId',
              ].includes(key)
          )
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const requestDatabase = yield* RequestDatabase
        const database = yield* requestDatabase.client
        return yield* Effect.tryPromise({
          try: async () => {
            admitAgentProfilePin(input)
            const payload: ApiAgentResponse = {
              agent: await createAgent(database, workspaceId, resolution.principal, input),
            }
            return workspaceJsonResponse(payload, resolution, request, { status: 201 })
          },
          catch: (error) =>
            error instanceof ControlPlaneProxyError
              ? new AgentCreateRefused({
                  code: error.code,
                  message: error.message,
                  resolution,
                  status: error.status,
                })
              : new WorkspaceRouteUnavailable(),
        })
      })
    ),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, params.workspaceId)),
      POST: ({ request, params }) => withRequestScope(() => post(request, params.workspaceId)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

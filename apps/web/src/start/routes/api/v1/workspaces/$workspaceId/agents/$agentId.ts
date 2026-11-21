import { createFileRoute } from '@tanstack/solid-router'
import { withRequestScope } from '../../../../../../../server/request-scope'
import type { ApiAgentResponse } from '@adea-ai/api-client'
import { archiveAgent, getAgentForUser } from '@adea-ai/db'
import { Effect } from 'effect'
import { applicationDatabase } from '../../../../../../../server/database'
import { withAgentProfileAvailability } from '../../../../../../../server/agent-profile-availability'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  admitWorkspaceRoute,
  WorkspaceRouteUnavailable,
} from '../../../../../../../server/effect/workspace-route'
import { projectAgentRouteMapping } from '../../../../../../../server/project-agent-request'
import { workspaceJsonResponse } from '../../../../../../../server/workspace-response'

type Context = { params: { agentId: string; workspaceId: string } }

function get(request: Request, { agentId, workspaceId }: Context['params']) {
  return runRequest(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
      const agent = yield* Effect.promise(() =>
        getAgentForUser(applicationDatabase(), workspaceId, agentId, resolution.principal)
      )
      if (!agent) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const [checked] = withAgentProfileAvailability([agent])
      const payload: ApiAgentResponse = { agent: checked! }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}

function remove(request: Request, { agentId, workspaceId }: Context['params']) {
  return runWriteRequest(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      yield* Effect.tryPromise({
        try: () => archiveAgent(applicationDatabase(), workspaceId, agentId, resolution.principal),
        catch: () => new WorkspaceRouteUnavailable(),
      })
      return workspaceJsonResponse({ archived: true as const }, resolution, request)
    }),
    { request, mapping: projectAgentRouteMapping(request) }
  )
}
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/$agentId')({
  server: {
    handlers: {
      GET: ({ request, params }) => withRequestScope(() => get(request, params)),
      DELETE: ({ request, params }) => withRequestScope(() => remove(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

import { createFileRoute } from '@tanstack/solid-router'
import { changeAgentProfile, getAgentForUser } from '@adea-ai/db'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import {
  agentProfileChange,
  agentProfileMapping,
} from '../../../../../../../../server/agent-profile-route'
import { runWriteRequest } from '../../../../../../../../server/effect/boundary'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
  withDesktopWorkspaceCors,
} from '../../../../../../../../server/desktop-workspace'
import { authorizeWorkspace } from '../../../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipal } from '../../../../../../../../server/workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from '../../../../../../../../server/workspace-response'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/$agentId/profile')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        withRequestScope(() => {
          const dependencies: Parameters<typeof agentProfileChange>[3] = {
            authorize: async (principal, permission, workspaceId) =>
              (await authorizeWorkspace(principal, permission, workspaceId)).allowed,
            failure: (failed, code, message, status) =>
              withDesktopWorkspaceCors(Response.json({ code, message }, { status }), failed),
            guard: guardDesktopWorkspaceRequest,
            invalid: workspaceInvalidRequestResponse,
            json: workspaceJsonResponse,
            resolvePrincipal: (incoming) => resolveWorkspacePrincipal(incoming),
            unavailable: workspaceUnavailableResponse,
            read: (database, workspaceId, agentId, principal) =>
              getAgentForUser(database, workspaceId, agentId, principal),
            persist: (database, workspaceId, agentId, principal, input) =>
              changeAgentProfile(database, workspaceId, agentId, principal, input),
          }
          return runWriteRequest(
            provideRequestDatabase(
              agentProfileChange(request, params.workspaceId, params.agentId, dependencies)
            ),
            { request, mapping: agentProfileMapping(request, dependencies) }
          )
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

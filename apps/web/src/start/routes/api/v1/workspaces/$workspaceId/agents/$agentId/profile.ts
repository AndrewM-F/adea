import { createFileRoute } from '@tanstack/solid-router'
import { changeAgentProfile, getAgentForUser } from '@adea-ai/db'
import { provideRequestDatabase } from '../../../../../../../../server/database'
import {
  agentProfileChange,
  agentProfileMapping,
} from '../../../../../../../../server/agent-profile-route'
import { runWriteRequest, runPromiseRequest } from '../../../../../../../../server/effect/boundary'
import {
  guardDesktopWorkspaceRequest,
  handleDesktopWorkspacePreflight,
} from '../../../../../../../../server/desktop-workspace'
import { authorizeWorkspace } from '../../../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../../../../server/workspace-principal-edge'
import { workspaceJsonResponse } from '../../../../../../../../server/workspace-response'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/agents/$agentId/profile')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        runPromiseRequest(request, () => {
          const dependencies: Parameters<typeof agentProfileChange>[3] = {
            authorize: async (principal, permission, workspaceId, options) =>
              (await authorizeWorkspace(principal, permission, workspaceId, options)).allowed,
            guard: guardDesktopWorkspaceRequest,
            json: workspaceJsonResponse,
            resolvePrincipal: resolveWorkspacePrincipalAtEdge,
            read: (database, workspaceId, agentId, principal) =>
              getAgentForUser(database, workspaceId, agentId, principal),
            persist: (database, workspaceId, agentId, principal, input) =>
              changeAgentProfile(database, workspaceId, agentId, principal, input),
          }
          return runWriteRequest(
            provideRequestDatabase(
              agentProfileChange(request, params.workspaceId, params.agentId, dependencies)
            ),
            { request, mapping: agentProfileMapping(request) }
          )
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

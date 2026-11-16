import { createFileRoute } from '@tanstack/solid-router'
import { changeAgentProfile, getAgentForUser } from '@adea-ai/db'
import { withRequestScope } from '../../../../../../../../server/request-scope'
import { applicationDatabase } from '../../../../../../../../server/database'
import { handleAgentProfileChange } from '../../../../../../../../server/agent-profile-route'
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
        withRequestScope(() =>
          handleAgentProfileChange(request, params.workspaceId, params.agentId, {
            authorize: async (principal, permission, workspaceId) =>
              (await authorizeWorkspace(principal, permission, workspaceId)).allowed,
            failure: (failed, code, message, status) =>
              withDesktopWorkspaceCors(Response.json({ code, message }, { status }), failed),
            guard: guardDesktopWorkspaceRequest,
            invalid: workspaceInvalidRequestResponse,
            json: workspaceJsonResponse,
            resolvePrincipal: (incoming) => resolveWorkspacePrincipal(incoming),
            unavailable: workspaceUnavailableResponse,
            read: (workspaceId, agentId, principal) =>
              getAgentForUser(applicationDatabase(), workspaceId, agentId, principal),
            persist: (workspaceId, agentId, principal, input) =>
              changeAgentProfile(applicationDatabase(), workspaceId, agentId, principal, input),
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

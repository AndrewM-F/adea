import { createFileRoute } from '@tanstack/solid-router'
import { requestManagementOperations } from '../../../../../server/management-composition'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { workspaceArchivePost } from '../../../../../server/workspace-archive-handler'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../server/workspace-principal-edge'

export const Route = createFileRoute('/api/workspaces/$workspaceId/archive')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        workspaceArchivePost(request, params.workspaceId, {
          operations: requestManagementOperations,
          resolvePrincipal: resolveWorkspacePrincipalAtEdge,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

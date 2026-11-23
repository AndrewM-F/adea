import { runPromiseRequest } from '../../../../../../../server/effect/boundary'
import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handleRetentionStatus } from '../../../../../../../server/retention-status-request'
import { authorizeWorkspace } from '../../../../../../../server/workspace-authorization'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../../../server/workspace-principal-edge'

export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/retention/status')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runPromiseRequest(request, () =>
          handleRetentionStatus(request, params, {
            authorize: authorizeWorkspace,
            resolve: resolveWorkspacePrincipalAtEdge,
          })
        ),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

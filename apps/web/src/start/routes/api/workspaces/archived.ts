import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { workspaceArchivedGet } from '../../../../server/workspace-archived-handler'
import { resolveWorkspacePrincipalAtEdge } from '../../../../server/workspace-principal-edge'

export const Route = createFileRoute('/api/workspaces/archived')({
  server: {
    handlers: {
      GET: ({ request }) =>
        workspaceArchivedGet(request, {
          resolvePrincipal: resolveWorkspacePrincipalAtEdge,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

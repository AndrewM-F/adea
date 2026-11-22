import { createFileRoute } from '@tanstack/solid-router'
import { applicationDatabase } from '../../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { workspaceArchivedGet } from '../../../../server/workspace-archived-handler'
import { resolveWorkspacePrincipal } from '../../../../server/workspace-principal'

export const Route = createFileRoute('/api/workspaces/archived')({
  server: {
    handlers: {
      GET: ({ request }) =>
        workspaceArchivedGet(request, {
          database: applicationDatabase,
          resolvePrincipal: resolveWorkspacePrincipal,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handleDeviceSync } from '../../../../../../../server/device-sync-routes'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/sync/$action')({
  server: {
    handlers: {
      POST: ({ request, params }) => handleDeviceSync(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

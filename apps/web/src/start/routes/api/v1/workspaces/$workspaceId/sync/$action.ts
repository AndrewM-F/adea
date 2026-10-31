import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { handleDeviceSync } from '../../../../../../../server/device-sync-routes'
import { withRequestScope } from '../../../../../../../server/request-scope'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/sync/$action')({
  server: {
    handlers: {
      POST: ({ request, params }) => withRequestScope(() => handleDeviceSync(request, params)),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

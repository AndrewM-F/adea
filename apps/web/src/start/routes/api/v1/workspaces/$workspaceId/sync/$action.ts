import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'

// Device sync pulls the Control Plane SDK catalog; load it on the sync path instead of isolate
// startup.
const deviceSyncRoutes = () => import('../../../../../../../server/device-sync-routes')
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/sync/$action')({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        (await deviceSyncRoutes()).handleDeviceSync(request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

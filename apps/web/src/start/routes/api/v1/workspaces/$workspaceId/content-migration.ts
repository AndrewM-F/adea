import { createFileRoute } from '@tanstack/solid-router'
import {
  handleContentMigrationPending,
  handleContentMigrationSeal,
} from '../../../../../../server/content-migration'
import { withRequestScope } from '../../../../../../server/request-scope'
// Only the primary device's desktop shell calls this, so no browser preflight is answered. The
// migration covers every channel in the workspace, not only those its member can read: the
// primary device holds the workspace content key, which opens every sealed body in every channel,
// so per-channel access is the server's to enforce, and a narrower migration would only leave
// private channels' text readable here for good.
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/content-migration')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        withRequestScope(() => handleContentMigrationPending(request, params)),
      POST: ({ request, params }) =>
        withRequestScope(() => handleContentMigrationSeal(request, params)),
    },
  },
})

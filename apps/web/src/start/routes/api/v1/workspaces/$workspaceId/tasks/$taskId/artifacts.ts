import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handleTaskAction } from '../../../../../../../../server/task-request'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/tasks/$taskId/artifacts')({
  server: {
    handlers: {
      POST: ({ request, params }) => handleTaskAction('artifacts', request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

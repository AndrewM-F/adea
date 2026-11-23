import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { handleTaskAction } from '../../../../../../../../server/task-request'
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/tasks/$taskId/dependencies')({
  server: {
    handlers: {
      POST: ({ request, params }) => handleTaskAction('dependencies', request, params),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

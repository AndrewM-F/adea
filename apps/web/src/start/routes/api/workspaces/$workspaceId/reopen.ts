import { createFileRoute } from '@tanstack/solid-router'
import { workspaceReopenProgram } from '../../../../../server/workspace-lifecycle-programs'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../server/effect/boundary'
import { provideRequestDatabase } from '../../../../../server/database'
import { lifecycleMapping } from '../../../../../server/workspace-lifecycle-request'

async function post(request: Request, workspaceId: string) {
  return runWriteRequest(provideRequestDatabase(workspaceReopenProgram(request, workspaceId)), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/$workspaceId/reopen')({
  server: {
    handlers: {
      POST: async ({ request, params }) => post(request, (await params).workspaceId),
      OPTIONS: ({ request }) => options(request),
    },
  },
})

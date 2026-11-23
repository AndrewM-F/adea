import { createFileRoute } from '@tanstack/solid-router'
import { workspaceClaimProgram } from '../../../../server/workspace-lifecycle-programs'
import { provideRequestDatabase } from '../../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../server/effect/boundary'
import { lifecycleMapping } from '../../../../server/workspace-lifecycle-request'

async function post(request: Request) {
  return runWriteRequest(provideRequestDatabase(workspaceClaimProgram(request)), {
    request,
    mapping: lifecycleMapping(request, (cause) => {
      throw cause
    }),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/claim')({
  server: {
    handlers: {
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => options(request),
    },
  },
})

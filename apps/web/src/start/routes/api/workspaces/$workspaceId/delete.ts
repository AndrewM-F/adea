import { createFileRoute } from '@tanstack/solid-router'
import { workspaceDeletionStateProgram } from '../../../../../server/workspace-lifecycle-programs'
import { provideRequestDatabase } from '../../../../../server/database'
import { resolveWorkspacePrincipalAtEdge } from '../../../../../server/workspace-principal-edge'
import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../server/effect/boundary'
import { lifecycleMapping } from '../../../../../server/workspace-lifecycle-request'
import { workspaceDeletionPost } from '../../../../../server/workspace-deletion-handler'

export const Route = createFileRoute('/api/workspaces/$workspaceId/delete')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        runRequest(
          provideRequestDatabase(workspaceDeletionStateProgram(request, params.workspaceId)),
          {
            request,
            mapping: lifecycleMapping(request, (cause) => {
              throw cause
            }),
          }
        ),
      POST: ({ request, params }) =>
        workspaceDeletionPost(request, params.workspaceId, {
          resolvePrincipal: resolveWorkspacePrincipalAtEdge,
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

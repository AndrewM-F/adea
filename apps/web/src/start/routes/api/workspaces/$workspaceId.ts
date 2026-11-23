import { createFileRoute } from '@tanstack/solid-router'
import {
  workspaceDetailProgram,
  workspaceUpdateProgram,
} from '../../../../server/workspace-lifecycle-programs'
import { provideRequestDatabase } from '../../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../../server/effect/boundary'
import { lifecycleMapping } from '../../../../server/workspace-lifecycle-request'

function throwCause(cause: unknown): never {
  throw cause
}

function get(request: Request, workspaceId: string) {
  return runRequest(provideRequestDatabase(workspaceDetailProgram(request, workspaceId)), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

function patch(request: Request, workspaceId: string) {
  return runWriteRequest(provideRequestDatabase(workspaceUpdateProgram(request, workspaceId)), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces/$workspaceId')({
  server: {
    handlers: {
      GET: async ({ request, params }) => get(request, (await params).workspaceId),
      PATCH: async ({ request, params }) => patch(request, (await params).workspaceId),
      OPTIONS: ({ request }) => options(request),
    },
  },
})

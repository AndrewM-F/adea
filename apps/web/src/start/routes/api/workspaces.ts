import { createFileRoute } from '@tanstack/solid-router'
import {
  workspaceListProgram,
  workspaceCreateProgram,
} from '../../../server/workspace-lifecycle-programs'
import { provideRequestDatabase } from '../../../server/database'
import { handleDesktopWorkspacePreflight } from '../../../server/desktop-workspace'
import { runRequest, runWriteRequest } from '../../../server/effect/boundary'
import { lifecycleMapping } from '../../../server/workspace-lifecycle-request'

function get(request: Request) {
  return runRequest(provideRequestDatabase(workspaceListProgram(request)), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

function post(request: Request) {
  return runWriteRequest(provideRequestDatabase(workspaceCreateProgram(request)), {
    request,
    mapping: lifecycleMapping(request, throwCause),
  })
}

/** The list and create programs have no store step the family answers: a cause is a defect. */
function throwCause(cause: unknown): never {
  throw cause
}

function options(request: Request) {
  return handleDesktopWorkspacePreflight(request)
}
export const Route = createFileRoute('/api/workspaces')({
  server: {
    handlers: {
      GET: ({ request }) => get(request),
      POST: ({ request }) => post(request),
      OPTIONS: ({ request }) => options(request),
    },
  },
})

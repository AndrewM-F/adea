import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runPromiseRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import { workspaceRouteResponse } from '../../../../../../../server/effect/workspace-route'
import {
  decideRoamToolApprovalProgram,
  roamToolApprovalsProgram,
} from '../../../../../../../server/roam-spending-tool-approvals'
import { workspaceInvalidRequestResponse } from '../../../../../../../server/workspace-response'

const answer =
  (program: typeof roamToolApprovalsProgram) =>
  ({ request, params }: { request: Request; params?: { workspaceId?: string } }) => {
    const { workspaceId } = params ?? {}
    return workspaceId
      ? runPromiseRequest(request, () =>
          runWriteRequest(program(request, workspaceId), {
            request,
            mapping: (error) =>
              workspaceRouteResponse(error, request, (cause) => {
                throw cause
              }),
          })
        )
      : workspaceInvalidRequestResponse(request)
  }

/** The steps that agents in the person's paid Roam chats wait to be allowed, and the answer to one. */
export const Route = createFileRoute(
  '/api/v1/workspaces/$workspaceId/roam-spending/tool-approvals'
)({
  server: {
    handlers: {
      GET: answer(roamToolApprovalsProgram),
      POST: answer(decideRoamToolApprovalProgram),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

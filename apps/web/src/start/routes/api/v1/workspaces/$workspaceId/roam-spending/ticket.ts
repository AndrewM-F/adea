import { createFileRoute } from '@tanstack/solid-router'
import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runPromiseRequest, runWriteRequest } from '../../../../../../../server/effect/boundary'
import { workspaceRouteResponse } from '../../../../../../../server/effect/workspace-route'
import { roamSpendingTicketProgram } from '../../../../../../../server/roam-spending-ticket'
import { workspaceInvalidRequestResponse } from '../../../../../../../server/workspace-response'

/** A ticket for Roam, for a person whose workspace pays. The route answers 404 unless it is set up. */
export const Route = createFileRoute('/api/v1/workspaces/$workspaceId/roam-spending/ticket')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        params?.workspaceId
          ? runPromiseRequest(request, () =>
              runWriteRequest(roamSpendingTicketProgram(request, params.workspaceId), {
                request,
                mapping: (error) =>
                  workspaceRouteResponse(error, request, (cause) => {
                    throw cause
                  }),
              })
            )
          : workspaceInvalidRequestResponse(request),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  externalAgentRouteMapping,
  externalAgentSharedFileUploadProgram,
} from '../../../../../../../server/effect/external-agents'

/** The desktop uploads one short-lived copy of a file attached in this link's chat. */
export const Route = createFileRoute('/api/v1/account/external-agents/$connectionId/files')({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(externalAgentSharedFileUploadProgram(request, params.connectionId), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

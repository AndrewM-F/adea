import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import {
  externalAgentRouteMapping,
  externalAgentSharedFilesEndProgram,
  externalAgentSharedFileUploadProgram,
} from '../../../../../../../server/effect/external-agents'

/**
 * The desktop uploads one short-lived copy of a file attached in this link's chat, and ends every
 * copy when the person turns sharing off.
 */
export const Route = createFileRoute('/api/v1/account/external-agents/$connectionId/files')({
  server: {
    handlers: {
      POST: async ({ request, params }) =>
        runWriteRequest(externalAgentSharedFileUploadProgram(request, params.connectionId), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      DELETE: async ({ request, params }) =>
        runWriteRequest(externalAgentSharedFilesEndProgram(request, params.connectionId), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

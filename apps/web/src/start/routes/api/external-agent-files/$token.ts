import { createFileRoute } from '@tanstack/solid-router'

import { runRequest } from '../../../../server/effect/boundary'
import {
  externalAgentRouteMapping,
  externalAgentSharedFileDownloadProgram,
} from '../../../../server/effect/external-agents'

/** An external agent downloads a short-lived shared file. The token in the path is the credential. */
export const Route = createFileRoute('/api/external-agent-files/$token')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(externalAgentSharedFileDownloadProgram(request, params.token), {
          request,
          mapping: externalAgentRouteMapping(request),
        }),
    },
  },
})

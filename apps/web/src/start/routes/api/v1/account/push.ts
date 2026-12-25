import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../server/desktop-workspace'
import { accountRouteMapping } from '../../../../../server/effect/account'
import { runRequest } from '../../../../../server/effect/boundary'
import { pushStatusProgram } from '../../../../../server/effect/push'

/** What this deployment can send notifications to, and this device's own choices. */
export const Route = createFileRoute('/api/v1/account/push')({
  server: {
    handlers: {
      GET: async ({ request }) =>
        runRequest(pushStatusProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

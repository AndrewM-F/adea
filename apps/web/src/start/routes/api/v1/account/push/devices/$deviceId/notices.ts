import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../../server/desktop-workspace'
import { accountRouteMapping } from '../../../../../../../../server/effect/account'
import { runRequest } from '../../../../../../../../server/effect/boundary'
import { pushPendingProgram } from '../../../../../../../../server/effect/push'

/** What a device was woken for. */
export const Route = createFileRoute('/api/v1/account/push/devices/$deviceId/notices')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(pushPendingProgram(request, params.deviceId), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

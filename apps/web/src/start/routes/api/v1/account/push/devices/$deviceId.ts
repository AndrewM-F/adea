import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { accountRouteMapping } from '../../../../../../../server/effect/account'
import { runWriteRequest } from '../../../../../../../server/effect/boundary'
import { pushRemoveProgram } from '../../../../../../../server/effect/push'

/** Stops notifications for one device. */
export const Route = createFileRoute('/api/v1/account/push/devices/$deviceId')({
  server: {
    handlers: {
      DELETE: async ({ request, params }) =>
        runWriteRequest(pushRemoveProgram(request, params.deviceId), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

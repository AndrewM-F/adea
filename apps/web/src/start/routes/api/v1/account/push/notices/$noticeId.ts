import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../../server/desktop-workspace'
import { accountRouteMapping } from '../../../../../../../server/effect/account'
import { runRequest } from '../../../../../../../server/effect/boundary'
import { pushOpenProgram } from '../../../../../../../server/effect/push'

/** Where a notification leads, decided when it is opened. */
export const Route = createFileRoute('/api/v1/account/push/notices/$noticeId')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        runRequest(pushOpenProgram(request, params.noticeId), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

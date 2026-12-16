import { createFileRoute } from '@tanstack/solid-router'

import { runWriteRequest } from '../../../../server/effect/boundary'
import {
  guestShareGuestProgram,
  guestShareRouteMapping,
} from '../../../../server/effect/guest-shares'

/** A guest opens a link (#409): the capability token in the body is the only credential. */
export const Route = createFileRoute('/api/guest-shares/open')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runWriteRequest(guestShareGuestProgram(request, 'open'), {
          request,
          mapping: guestShareRouteMapping(request),
        }),
    },
  },
})

import { createFileRoute } from '@tanstack/solid-router'

import { handleDesktopWorkspacePreflight } from '../../../../../../server/desktop-workspace'
import { runRequest } from '../../../../../../server/effect/boundary'
import {
  accountProfilePhotoProgram,
  accountRouteMapping,
} from '../../../../../../server/effect/account'

/**
 * Uploads the signed-in account's photo. The body is the image: PNG, JPEG or WebP, up to 256 KB
 * and 512 px on a side. Clearing it is `POST /api/v1/account/profile` with `photo: null`.
 */
export const Route = createFileRoute('/api/v1/account/profile/photo')({
  server: {
    handlers: {
      POST: async ({ request }) =>
        runRequest(accountProfilePhotoProgram(request), {
          request,
          mapping: accountRouteMapping(request),
        }),
      OPTIONS: ({ request }) => handleDesktopWorkspacePreflight(request),
    },
  },
})

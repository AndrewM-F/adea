import { createFileRoute } from '@tanstack/solid-router'
import { Effect } from 'effect'
import { runRequest } from '../../../server/effect/boundary'
import { RuntimeConfig } from '../../../server/effect/runtime-config'
import { productionEntryAccessDependencies } from '../../../server/workspace-principal-edge'
import { readWorkspaceEntryAccessEffect } from '../../../server/workspace-entry-access'

// This route has no expected failure: its only errors are defects, which runRequest rethrows.
const noExpectedFailure = (error: never): Response => error

const ENTRY_STATUS = { allowed: 200, 'sign-in': 401, denied: 403, unavailable: 503 } as const

// Never turn this per-request allowlist decision into a public/static cache.
const entryAccess = Effect.gen(function* () {
  const { environment } = yield* RuntimeConfig
  const access = yield* readWorkspaceEntryAccessEffect(
    productionEntryAccessDependencies(environment)
  )
  return Response.json(
    { access },
    {
      status: ENTRY_STATUS[access],
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization' },
    }
  )
})

export const Route = createFileRoute('/api/web-entry')({
  server: {
    handlers: {
      GET: ({ request }) => runRequest(entryAccess, { request, mapping: noExpectedFailure }),
    },
  },
})

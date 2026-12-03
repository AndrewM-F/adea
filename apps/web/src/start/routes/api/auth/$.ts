import { Effect, Layer } from 'effect'

import { provideRequestDatabase } from '../../../../server/database'
import { runWriteRequest } from '../../../../server/effect/boundary'
import { RequestDatabase } from '../../../../server/effect/database'
import { RuntimeConfig } from '../../../../server/effect/runtime-config'
import { AuthDatabase, authDatabaseLayer } from '../../../../server/effect/auth-database'
import { createFileRoute } from '@tanstack/solid-router'
import { handleAuthRequest } from '@adea-ai/auth/server'

import { applicationAccountDeletion } from '../../../../server/account-deletion'
import { durablePasswordHasher } from '../../../../server/password-hasher'
import { workerBindings } from '../../../../server/worker-bindings'
import { AuthDeliveryService, authDeliveryLayer } from '../../../../server/effect/auth-delivery'

type RouteMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'

// The splat segment is the auth API path; the toolkit owns its routing.
function proxy(method: RouteMethod) {
  return ({ request, params }: { request: Request; params: Record<string, string | undefined> }) =>
    runWriteRequest(
      provideRequestDatabase(
        Effect.gen(function* () {
          const auth = yield* AuthDatabase
          const databaseConnectionString = yield* auth.connectionString
          const delivery = yield* (yield* AuthDeliveryService).delivery
          const { environment } = yield* RuntimeConfig
          const requestDatabase = yield* RequestDatabase
          const client = yield* requestDatabase.client
          const passwordHasher = durablePasswordHasher(workerBindings()?.PASSWORD_HASHER)
          return yield* Effect.promise(() =>
            handleAuthRequest(
              method,
              request,
              decodeURIComponent(params['_splat'] ?? ''),
              environment,
              {
                accountDeletion: applicationAccountDeletion(() => client),
                delivery,
                databaseConnectionString,
                ...(passwordHasher ? { passwordHasher } : {}),
              }
            )
          )
        }).pipe(Effect.provide(Layer.mergeAll(authDatabaseLayer, authDeliveryLayer)))
      ),
      { request, mapping: (error: never): Response => error }
    )
}

export const Route = createFileRoute('/api/auth/$')({
  server: {
    handlers: {
      DELETE: proxy('DELETE'),
      GET: proxy('GET'),
      PATCH: proxy('PATCH'),
      POST: proxy('POST'),
      PUT: proxy('PUT'),
    },
  },
})

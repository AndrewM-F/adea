import { Effect, Exit } from 'effect'
import {
  authOriginRefusal,
  deletionBodyRefusal,
  createBetterAuthService,
  createUnconfiguredDelivery,
  deliveryFailureResponse,
  trackAuthDeliveryFailures,
  withNoStore,
  type AuthEnvironment,
  type AuthServiceConsumer,
} from '@adea-ai/auth/server'

type RouteMethod = 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT'

/** The real Better Auth handler is a Promise API; the request lifecycle remains owned here. */
export function authRequestEffect(
  method: RouteMethod,
  request: Request,
  environment: AuthEnvironment,
  consumer: AuthServiceConsumer,
  createService: typeof createBetterAuthService = createBetterAuthService
): Effect.Effect<Response> {
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const tracked = yield* Effect.sync(() =>
        trackAuthDeliveryFailures(consumer.delivery ?? createUnconfiguredDelivery())
      )
      const service = yield* Effect.sync(() =>
        createService(
          environment,
          tracked.delivery,
          consumer.databaseConnectionString,
          consumer.accountDeletion,
          consumer.passwordHasher,
          consumer.sessionEnded
        )
      )
      const response = yield* Effect.exit(
        Effect.gen(function* () {
          const refusal = authOriginRefusal(method, request, service.config)
          if (refusal) return refusal
          if (method === 'POST' && new URL(request.url).pathname.endsWith('/delete-user')) {
            const body = yield* Effect.tryPromise({
              try: () => request.clone().json(),
              catch: () => null,
            }).pipe(Effect.catch(() => Effect.succeed(null)))
            const deletionRefusal = deletionBodyRefusal(body)
            if (deletionRefusal) return withNoStore(deletionRefusal)
          }
          const value = yield* Effect.promise(() => service.auth.handler(request))
          const result = withNoStore(value)
          return deliveryFailureResponse(request, result, tracked.failure()) ?? result
        })
      )
      const cleanup = yield* Effect.exit(Effect.promise(() => service.close()))
      if (Exit.isFailure(cleanup)) return yield* Effect.failCause(cleanup.cause)
      if (Exit.isFailure(response)) return yield* Effect.failCause(response.cause)
      return response.value
    })
  )
}

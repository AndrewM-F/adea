/**
 * The auth message delivery as an Effect service (adea#285 C1). The auth edge yields the delivery
 * its request uses, and a runtime or test can provide another one. The live layer reads the
 * configuration per request, as `authDeliveryForRequest` always did.
 */
import type { AuthDelivery } from '@adea-ai/auth/server'
import { Context, Effect, Layer } from 'effect'

import { authDeliveryForRequest } from '../auth-delivery'
import { runtimeEnvironment } from './runtime-config'

export interface AuthDeliveryShape {
  readonly delivery: Effect.Effect<AuthDelivery>
}

export class AuthDeliveryService extends Context.Service<AuthDeliveryService, AuthDeliveryShape>()(
  '@adea/web/AuthDelivery'
) {}

/** The live port: the delivery of this Worker's configuration, read when the program runs. */
export const authDeliveryLayer: Layer.Layer<AuthDeliveryService> = Layer.succeed(
  AuthDeliveryService,
  { delivery: Effect.sync(() => authDeliveryForRequest(runtimeEnvironment())) }
)

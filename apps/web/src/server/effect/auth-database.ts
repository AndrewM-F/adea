/**
 * The auth database connection as an Effect service (adea#285 C4). The auth edge (the Better Auth
 * catch-all and the desktop authorize route) reads the connection through this port, so a test or
 * a runtime can provide another connection without changing the route. The live layer reads the
 * binding per request, as `authDatabaseConnectionForRequest` always did.
 */
import { Context, Effect, Layer } from 'effect'

import { authDatabaseConnectionForRequest } from '../auth-database'
import { workerBindings } from '../worker-bindings'
import { RuntimeConfig, type RuntimeEnvironment } from './runtime-config'

export interface AuthDatabaseShape {
  /** The auth connection string for this request, or undefined for the local fixture. */
  readonly connectionString: Effect.Effect<string | undefined>
}

export class AuthDatabase extends Context.Service<AuthDatabase, AuthDatabaseShape>()(
  '@adea/web/AuthDatabase'
) {}

/**
 * The auth connection string for the current request, read from the Worker's binding. The Promise
 * edges (the principal and entry-access dependencies) read it through this module, the one place
 * that imports the connection helper.
 */
export const readAuthConnectionString = (environment: RuntimeEnvironment): string | undefined =>
  authDatabaseConnectionForRequest(workerBindings(), environment)

/** The live port: the Worker's auth binding, read when the program runs. */
export const authDatabaseLayer: Layer.Layer<AuthDatabase, never, RuntimeConfig> = Layer.effect(
  AuthDatabase,
  Effect.map(RuntimeConfig, ({ environment }) => ({
    connectionString: Effect.sync(() => readAuthConnectionString(environment)),
  }))
)

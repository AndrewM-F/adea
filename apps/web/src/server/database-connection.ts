import { readDatabaseUrl, type DatabaseEnvironment } from '@adea-ai/db/config'

import { servedByRunner } from './request-runner'
import { workerBindings } from './worker-bindings'
import { runtimeEnvironment } from './effect/runtime-config'

/** Which connection role the Worker resolved: the edge pooler or a direct URL. */
type DatabaseConnectionSource = 'hyperdrive' | 'direct'

export interface ResolvedDatabaseConnection {
  connectionString: string
  source: DatabaseConnectionSource
}

function readHyperdriveConnectionString(): string | undefined {
  // The Worker entry captures bindings before any request is handled, so an
  // absent binding here means a non-Workers runtime (Bun tests, scripts), which
  // resolves DATABASE_URL instead. Hyperdrive terminates TLS on its own hop, so
  // the binding string is not held to the hosted `sslmode` rule that a direct
  // URL must satisfy.
  const connectionString = workerBindings()?.HYPERDRIVE?.connectionString
  if (typeof connectionString !== 'string' || connectionString.length === 0) return undefined
  return connectionString
}

export function resolveDatabaseConnection(
  environment: DatabaseEnvironment = runtimeEnvironment()
): ResolvedDatabaseConnection {
  const hyperdrive = readHyperdriveConnectionString()
  if (hyperdrive !== undefined) return { connectionString: hyperdrive, source: 'hyperdrive' }
  return { connectionString: readDatabaseUrl(environment), source: 'direct' }
}

export function resolveDatabaseConnectionString(
  environment: DatabaseEnvironment = runtimeEnvironment()
): string {
  return resolveDatabaseConnection(environment).connectionString
}

function isWorkersRuntime(): boolean {
  return globalThis.navigator?.userAgent === 'Cloudflare-Workers'
}

export function shouldRegisterDatabaseShutdownHooks(): boolean {
  // Workers isolates never receive SIGINT/SIGTERM; skip process hooks there.
  return !isWorkersRuntime()
}

/**
 * Whether the request's database client must be closed by the request scope (adea#292).
 *
 * On Workers it need not be. A socket opened during an invocation belongs to that invocation: no
 * other request can use it, and the runtime closes it when the invocation ends. Cloudflare's
 * Hyperdrive guidance says so directly ("You do not need to call `client.end()`, `sql.end()` ...
 * Workers-to-Hyperdrive connections are automatically cleaned up when the request or invocation
 * ends", hyperdrive/concepts/connection-lifecycle). Closing it ourselves cost every request a
 * Terminate write and Postgres.js's teardown, inside the CPU limit. Everywhere else (Bun tests,
 * scripts, a Node server) nothing closes the socket for us, so the scope closes it as before. A
 * runner object (`request-runner.ts`) is such a place too: its context lives across requests, so a
 * client left open would hold its connection until the database refused new ones.
 */
export function shouldCloseDatabaseWithRequest(): boolean {
  return !isWorkersRuntime() || servedByRunner()
}

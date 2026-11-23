/**
 * The request's database as an Effect service (adea#285).
 *
 * A route family provides it with `provideRequestDatabase` from `../database` (server-only), next to
 * its `runRequest` or `runWriteRequest` call. The boundary itself does not import the database, so
 * client bundles that share boundary code never reach it.
 *
 * The client is still the one `applicationDatabase` opens: one short-lived client per request,
 * opened on first use and closed with the request scope. This module only changes how Effect code
 * reaches it. It does not move durable authority: transactions, idempotency keys and their
 * conflict handling stay in `@adea-ai/db`, which keeps its Promise API.
 *
 * Every method wraps a Promise with `Effect.promise`, so a rejected query stays a defect and the
 * boundary rethrows the original error, exactly as the Promise handler did.
 *
 * - `use` runs one read or a sequence of statements. It may be interrupted when the client goes
 *   away during a read; the request scope then closes the client, which ends the query.
 * - `transaction` runs a writing transaction. It is uninterruptible: once it starts, it commits or
 *   rolls back on its own terms, and the request scope waits for it. It is never retried here.
 */
import type { AgentHqDatabase, AgentHqTransaction } from '@adea-ai/db'
import { Context, Effect, Layer } from 'effect'

export type RequestDatabaseService = {
  /** The request's client, opened on first use. Fails as a defect once the scope is closing. */
  readonly client: Effect.Effect<AgentHqDatabase>
  readonly use: <A>(work: (database: AgentHqDatabase) => PromiseLike<A>) => Effect.Effect<A>
  readonly transaction: <A>(
    work: (transaction: AgentHqTransaction) => Promise<A>
  ) => Effect.Effect<A>
}

export class RequestDatabase extends Context.Service<RequestDatabase, RequestDatabaseService>()(
  '@adea/web/RequestDatabase'
) {}

/** Builds the service over `open`, which returns the request's client. */
export function makeRequestDatabase(open: () => AgentHqDatabase): RequestDatabaseService {
  const client = Effect.sync(open)
  return {
    client,
    use: (work) => Effect.flatMap(client, (database) => Effect.promise(() => work(database))),
    transaction: (work) =>
      Effect.uninterruptible(
        Effect.flatMap(client, (database) => Effect.promise(() => database.transaction(work)))
      ),
  }
}

/** Provides {@link RequestDatabase} over `open`, the request's client (`applicationDatabase`). */
export function requestDatabaseLayer(open: () => AgentHqDatabase): Layer.Layer<RequestDatabase> {
  return Layer.succeed(RequestDatabase, makeRequestDatabase(open))
}

/** The request's client as an Effect: `yield* requestDatabaseClient` inside a program that `provideRequestDatabase` wraps. */
export const requestDatabaseClient = Effect.flatMap(RequestDatabase, (service) => service.client)

/**
 * The request's client as an opener: `open()` yields the client on the call, not before. Use it where
 * the client is needed only after some earlier check has passed, so a refused request opens nothing.
 */
export const requestDatabaseOpener = Effect.map(
  RequestDatabase,
  (service) => (): AgentHqDatabase => Effect.runSync(service.client)
)

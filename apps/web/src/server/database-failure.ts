import { withDesktopWorkspaceCors } from './desktop-workspace'

/**
 * SQLSTATEs that say the server, the way to it or its load stopped the work, never that the request
 * was wrong: connection (08), resources (53), operator or timeout (57), system and Hyperdrive (58),
 * a serialization failure or deadlock, a lock timeout, and an idle or overlong transaction. A read
 * sent beside one that failed is refused with 25P02 and can be the first to report it.
 */
const TEMPORARY_SQLSTATE = /^(?:(?:08|53|57|58)[0-9A-Z]{3}|40001|40003|40P01|55P03|25P0[2-4])$/
/** What Postgres.js and the socket report when the connection fails or closes under a statement. */
const TEMPORARY_CONNECTION = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
])

/**
 * The code of the database failure under `cause` when it is a temporary one, else undefined. The
 * driver error sits below drizzle's query error, so the cause chain is followed.
 */
export function temporaryDatabaseFailure(cause: unknown): string | undefined {
  let failure = cause
  for (let depth = 0; failure instanceof Error && depth < 8; depth += 1) {
    const code: unknown = Reflect.get(failure, 'code')
    if (
      typeof code === 'string' &&
      (TEMPORARY_SQLSTATE.test(code) || TEMPORARY_CONNECTION.has(code))
    )
      return code
    failure = failure.cause
  }
  return undefined
}

/**
 * For a read whose refusal reads as absence: undefined, except that a temporary database failure is
 * thrown on, since nothing was read.
 */
export function absentUnlessTemporary(error: unknown): undefined {
  if (temporaryDatabaseFailure(error)) throw error
  return undefined
}

/**
 * The answer to a request the database could not finish: 503, so the client keeps what it holds and
 * asks again. A 4xx would tell it that its request was wrong or its target gone. A write may still
 * have been saved (the connection can close after the commit), so the message does not say it was not.
 */
export function databaseUnavailableResponse(request: Request, code: string): Response {
  console.error(JSON.stringify({ event: 'database_unavailable', code }))
  return withDesktopWorkspaceCors(
    Response.json(
      { code: 'temporarily_unavailable', message: 'ADEA is unreachable. Try again shortly.' },
      { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '1' } }
    ),
    request
  )
}

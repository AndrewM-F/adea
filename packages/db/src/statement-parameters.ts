import { type SQL, sql } from 'drizzle-orm'

/**
 * Statement parameters whose Postgres type is stated up front (adea#292).
 *
 * postgres.js sends a statement in one round trip (Parse, Describe, Bind, Execute, Sync) only when
 * it knows the type of every parameter, or when the unknown ones are null or numbers. A string or
 * boolean parameter has no type of its own, so the driver first sends Parse and Describe, waits for
 * the server's parameter types, and only then binds: two round trips, two socket writes and two
 * reads. A Worker opens a fresh connection for every request, so nothing is ever prepared already
 * and every such statement pays that second trip.
 *
 * These helpers name the type the server would infer anyway, from the column the value is compared
 * with. The value is still a bound parameter (nothing is written into the SQL text), and the bytes
 * sent are the same: postgres.js serializes uuid and text strings as they are, a boolean as `t` or
 * `f`, and a timestamptz as drizzle's ISO string. Use each helper only against a column of exactly
 * that type; the integration tests run the statements that use them against Postgres.
 *
 * A database whose client has no `typed` (a transaction, or a test double) gets the plain value, and
 * the statement runs as before.
 */

/** Postgres type OIDs (`pg_type.oid`), fixed by Postgres itself. */
const OID = { boolean: 16, text: 25, timestamptz: 1184, uuid: 2950 } as const

type TypedClient = { typed: (value: unknown, oid: number) => unknown }

export type StatementParameters = Readonly<{
  boolean: (value: boolean) => SQL
  text: (value: string) => SQL
  timestamptz: (value: Date) => SQL
  uuid: (value: string) => SQL
}>

export function statementParameters(database: unknown): StatementParameters {
  const client = (database as { $client?: Partial<TypedClient> } | null)?.$client
  const typed = typeof client?.typed === 'function' ? (client as TypedClient) : null
  const bind = (value: unknown, oid: number): SQL => sql`${typed ? typed.typed(value, oid) : value}`
  return {
    boolean: (value) => bind(value, OID.boolean),
    text: (value) => bind(value, OID.text),
    // drizzle's timestamp column sends `toISOString()`; this sends the same string.
    timestamptz: (value) => bind(value.toISOString(), OID.timestamptz),
    uuid: (value) => bind(value, OID.uuid),
  }
}

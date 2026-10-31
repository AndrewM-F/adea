import { describe, expect, test } from 'bun:test'
import { getTableColumns, getTableName, is } from 'drizzle-orm'
import { PgTable } from 'drizzle-orm/pg-core'

import * as schema from '../../src/schema'

// Residency of credentials (M18.02.2, #1226; TDD A38). Provider keys stay on the user's device: the
// durable agent runs there and the server never stores them. Server-side secrets are kept only as
// digests (session and invitation credentials) or as public material (runtime node public keys).
// This guard fails when a column that would hold a raw reusable secret appears in the app schema,
// so a provider key, access token or password cannot start being stored by a schema change alone.
//
// It reads column names, not values: a secret written into a free-form text or JSON column is not
// caught here. The export and restore canary tests cover values on those paths.

const rawSecretColumn =
  /(^|_)(api|provider|model|anthropic|openai|private|secret|access|refresh|client|bearer|oauth)_?(key|keys|token|tokens|secret)($|_)|(^|_)(password|passphrase|passwd)($|_)|(^|_)secret($|_)|(^|_)(raw|plain)_?(credential|token|key)($|_)/

// Names that look like secrets but hold only a digest, a public key, an identifier or a counter.
const notASecret = new Set([
  'auth_grant_id',
  'credential_digest',
  'dispatch_key',
  'icon_key',
  'idempotency_key',
  'key_epoch_id',
  'key_version',
  'public_key',
  'signing_key_id',
  'token_digest',
])

const columns = Object.values(schema)
  .filter((value): value is PgTable => is(value, PgTable))
  .flatMap((table) =>
    Object.values(getTableColumns(table)).map((column) => ({
      column: column.name,
      table: getTableName(table),
    }))
  )

describe('server-side credential residency', () => {
  test('the guard recognizes the column names a stored provider key or raw secret would take', () => {
    for (const name of [
      'provider_key',
      'provider_api_key',
      'api_key',
      'apikey',
      'anthropic_api_key',
      'openai_key',
      'model_token',
      'access_token',
      'refresh_token',
      'client_secret',
      'oauth_token',
      'private_key',
      'password_hash',
      'secret',
      'webhook_secret',
      'raw_token',
    ])
      expect(`${name}:${rawSecretColumn.test(name)}`).toBe(`${name}:true`)
    for (const name of notASecret)
      expect(`${name}:${rawSecretColumn.test(name)}`).toBe(`${name}:false`)
  })

  test('no app-schema column can hold a provider key or other raw reusable secret', () => {
    expect(columns.length).toBeGreaterThan(100)
    const offenders = columns
      .filter(({ column }) => !notASecret.has(column) && rawSecretColumn.test(column))
      .map(({ column, table }) => `${table}.${column}`)
    expect(offenders).toEqual([])
  })

  test('the session and invitation credentials the server does hold are stored only as digests', () => {
    const credentialColumns = columns
      .filter(({ column }) => /credential|token/.test(column) && !/(_id|_at|tokens)$/.test(column))
      .map(({ column, table }) => `${table}.${column}`)
      .toSorted()
    expect(credentialColumns.length).toBeGreaterThan(0)
    for (const name of credentialColumns) expect(name).toMatch(/_digest$/)
  })
})

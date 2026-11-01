import { describe, expect, test } from 'bun:test'

import { directFixtureUrl, withFixtureSession, type FixtureSql } from '../fixtures/fixture-session'

const connectionUrl = process.env.DATABASE_URL
const fixtureSchema = 'pg_temp'

const migrationSql = (file: string) =>
  Bun.file(new URL(`../../drizzle/${file}`, import.meta.url)).text()

/**
 * The legacy replica table and its two enums as they stood before 0075, in this session only. Only
 * the columns this test writes are kept: the migration reads nothing but the row count.
 */
async function replicasBeforeDrop(client: FixtureSql) {
  await client`create type pg_temp.content_replica_kind as enum ('local_authority', 'self_hosted_authority', 'agent_hq_e2ee_sync')`
  await client`create type pg_temp.content_replica_availability as enum ('available', 'offline', 'missing', 'deleted')`
  await client`create temporary table content_replicas (id uuid primary key, replica_kind pg_temp.content_replica_kind not null, availability pg_temp.content_replica_availability not null, ciphertext text not null)`
}

/** Applies the migration's statements to the session's copies, in one transaction as the migrator does. */
async function apply(client: FixtureSql, file: string) {
  const statements = (await migrationSql(file))
    .replaceAll('"app"', `"${fixtureSchema}"`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter(Boolean)
  await client.begin(async (transaction) => {
    for (const statement of statements) await transaction.unsafe(statement)
  })
}

const tempObjects = (client: FixtureSql) =>
  client`select (select count(*)::int from pg_class where relname = 'content_replicas' and relnamespace = pg_my_temp_schema()) as tables, (select count(*)::int from pg_type where typname in ('content_replica_kind', 'content_replica_availability') and typnamespace = pg_my_temp_schema()) as types`

describe.skipIf(!connectionUrl)('dropping the legacy content-replica table', () => {
  test('0075 deletes the replica rows with the table and drops both enums', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const namespace = client(fixtureSchema)
      await replicasBeforeDrop(client)
      await client`create temporary table unrelated_rows (id uuid primary key)`
      const unrelatedId = crypto.randomUUID()
      await client`insert into ${namespace}.unrelated_rows (id) values (${unrelatedId})`
      await client`insert into ${namespace}.content_replicas (id, replica_kind, availability, ciphertext) values (${crypto.randomUUID()}, 'agent_hq_e2ee_sync', 'available', 'AAAAAAAAAAAAAAAAAAAAAA'), (${crypto.randomUUID()}, 'local_authority', 'deleted', 'BBBBBBBBBBBBBBBBBBBBBB')`

      // No refusal: the migration runs to the end with rows present.
      await apply(client, '0075_drop_content_replicas.sql')
      expect(await tempObjects(client)).toEqual([{ tables: 0, types: 0 }])
      expect(await client`select id from ${namespace}.unrelated_rows`).toEqual([
        { id: unrelatedId },
      ])
    })
  })

  test('0075 drops the empty table and both enums', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      await replicasBeforeDrop(client)
      await apply(client, '0075_drop_content_replicas.sql')
      expect(await tempObjects(client)).toEqual([{ tables: 0, types: 0 }])
    })
  })
})

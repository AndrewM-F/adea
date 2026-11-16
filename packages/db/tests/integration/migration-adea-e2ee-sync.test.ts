import { describe, expect, test } from 'bun:test'

import { directFixtureUrl, withFixtureSession, type FixtureSql } from '../fixtures/fixture-session'

const connectionUrl = process.env.DATABASE_URL
const fixtureSchema = 'pg_temp'

const migrationSql = () =>
  Bun.file(new URL('../../drizzle/0080_adea_e2ee_sync.sql', import.meta.url)).text()

/** Applies the migration to the session's copies, in one transaction as the migrator does. */
async function apply(client: FixtureSql) {
  const statement = (await migrationSql()).replaceAll('"app"', `"${fixtureSchema}"`)
  await client.begin((transaction) => transaction.unsafe(statement))
}

async function labels(client: FixtureSql) {
  const rows = await client<{ label: string }[]>`
    select enumlabel as label from pg_enum
    where enumtypid = to_regtype('pg_temp.content_synchronization_policy')
    order by enumsortorder`
  return rows.map((row) => row.label)
}

describe.skipIf(!connectionUrl)('renaming the synchronized content policy', () => {
  test('0080 renames the stored value in place and is idempotent', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const namespace = client(fixtureSchema)
      await client`create type pg_temp.content_synchronization_policy as enum ('local_only', 'e2e_optional', 'agent_hq_e2ee_sync')`
      await client`create temporary table content_refs (id uuid primary key, synchronization_policy pg_temp.content_synchronization_policy not null)`
      const [synced, local] = [crypto.randomUUID(), crypto.randomUUID()]
      await client`insert into ${namespace}.content_refs (id, synchronization_policy) values (${synced}, 'agent_hq_e2ee_sync'), (${local}, 'local_only')`

      await apply(client)
      expect(await labels(client)).toEqual(['local_only', 'e2e_optional', 'adea_e2ee_sync'])
      const read = async () =>
        Object.fromEntries(
          (
            await client<{ id: string; policy: string }[]>`
              select id, synchronization_policy::text as policy from ${namespace}.content_refs`
          ).map((row) => [row.id, row.policy])
        )
      expect(await read()).toEqual({ [synced]: 'adea_e2ee_sync', [local]: 'local_only' })

      // A second run (a re-applied or already-renamed database) changes nothing.
      await apply(client)
      expect(await labels(client)).toEqual(['local_only', 'e2e_optional', 'adea_e2ee_sync'])
      expect(await read()).toEqual({ [synced]: 'adea_e2ee_sync', [local]: 'local_only' })
    })
  })
})

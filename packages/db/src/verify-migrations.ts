import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { migrateOwnedSchema } from './scoped-migrations'

import { createDatabase } from './connection'
import { migrationConnection } from './migration-target'
import { assertDatabaseMigrationHistoryCompatible } from './migration-history-preflight'

const target = migrationConnection()
const connection = createDatabase(target.connectionUrl, target.options)
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url))
// Optional: stop after this journal tag (for example `0072_device_lead_profile_pin`) so a release
// can apply a deployed-in-two-steps migration range. Unset or empty means every pending migration.
const throughTag = process.env['DATABASE_MIGRATION_TARGET'] || undefined

async function migrationState() {
  const rows = await connection.client<
    Array<{ created_at: string; hash: string; id: number }>
  >`SELECT id, hash, created_at FROM app.__drizzle_migrations ORDER BY id`
  return {
    count: rows.length,
    fingerprint: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
  }
}

try {
  await assertDatabaseMigrationHistoryCompatible(connection, migrationsFolder)

  await migrateOwnedSchema(
    connection.client,
    migrationsFolder,
    'app',
    Boolean(target.options.tls),
    throughTag
  )
  const first = await migrationState()

  await migrateOwnedSchema(
    connection.client,
    migrationsFolder,
    'app',
    Boolean(target.options.tls),
    throughTag
  )
  const second = await migrationState()

  if (first.count === 0 || first.fingerprint !== second.fingerprint) {
    throw new Error('Migration history changed after a deterministic rerun')
  }

  console.log(
    `Migration verification passed (${second.count} applied migration(s)${throughTag ? `, through ${throughTag}` : ''})`
  )
} finally {
  await connection.close()
}

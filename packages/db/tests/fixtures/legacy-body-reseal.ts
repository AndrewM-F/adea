import { rmSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/postgres-js/migrator'

import { DRIZZLE_DIR, migrationsFolderBefore } from './cutover-rehearsal'

type MigrationDatabase = Parameters<typeof migrate>[0]
type MigrationOptions = Omit<Parameters<typeof migrate>[1], 'migrationsFolder'>

/**
 * Migrate to the head of the chain keeping the rehearsal's seeded bodies. The drop of `body_text`
 * deletes any message whose body is still plaintext, so a rehearsal that seeds legacy plaintext
 * rows and asserts they survive seals them first, with the fixture seal `sealedBody` uses. This
 * is test setup only; production deletes plaintext bodies and re-seals nothing.
 */
export async function migrateResealingLegacyBodies(
  db: MigrationDatabase,
  options: MigrationOptions = {}
): Promise<void> {
  const beforeDrop = migrationsFolderBefore('0073_drop_message_body_text')
  try {
    await migrate(db, { ...options, migrationsFolder: beforeDrop })
  } finally {
    rmSync(beforeDrop, { recursive: true, force: true })
  }
  await db.execute(sql`
    update app.messages
    set body_sealed = jsonb_build_object(
          'workspaceId', workspace_id::text,
          'messageId', id::text,
          'field', 'body',
          'ckv', 1,
          'nonce', 'AAAAAAAAAAAAAAAA',
          'ciphertext', translate(
            replace(encode(convert_to(body_text, 'UTF8'), 'base64'), E'\n', ''),
            '+/=',
            '-_'
          )
        ),
        body_text = null
    where body_text is not null`)
  await migrate(db, { ...options, migrationsFolder: DRIZZLE_DIR })
}

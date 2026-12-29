import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkMigration, guardedTags, LAST_UNGUARDED } from './check-migration-safety.ts'

const drizzle = join(import.meta.dir, '../../packages/db/drizzle')
const messages = (sql: string) => checkMigration('m.sql', sql).map(({ message }) => message)

test('additive changes pass without a reason', () => {
  for (const sql of [
    'CREATE TABLE "app"."a" ("id" uuid PRIMARY KEY NOT NULL, "name" text NOT NULL);',
    'ALTER TABLE "app"."a" ADD COLUMN "b" text;',
    'ALTER TABLE "app"."a" ADD COLUMN "b" integer DEFAULT 1 NOT NULL;',
    'ALTER TABLE "app"."a" ADD COLUMN "b" uuid GENERATED ALWAYS AS (("c"->>\'id\')::uuid) STORED;',
    'ALTER TABLE "app"."a" ADD CONSTRAINT "a_b_unique" UNIQUE("b");',
    'ALTER TABLE "app"."a" DROP CONSTRAINT "a_b_unique";',
    'ALTER TABLE "app"."a" ALTER COLUMN "b" DROP NOT NULL;',
    'CREATE INDEX "a_idx" ON "app"."a" ("b");DROP INDEX "app"."old_idx";',
    'ALTER TYPE "app"."kind" ADD VALUE \'other\';',
    'UPDATE "app"."a" SET "b" = \'x\' WHERE "b" IS NULL;',
    '-- DROP TABLE "app"."a";\nSELECT 1;',
    `INSERT INTO "app"."a" ("b") VALUES ('DELETE FROM it''s; TRUNCATE');`,
  ])
    expect({ sql, found: messages(sql) }).toEqual({ sql, found: [] })
})

test('a statement that breaks the running version or deletes rows needs a reason', () => {
  for (const sql of [
    'DROP TABLE "app"."a";',
    'ALTER TABLE "app"."a" DROP COLUMN "b";',
    'drop   type "app"."kind";',
    'TRUNCATE "app"."a";',
    'DELETE FROM "app"."a" WHERE "b" = 1;',
    'ALTER TABLE "app"."a" RENAME COLUMN "b" TO "c";',
    'ALTER TABLE "app"."a" RENAME TO "c";',
    'ALTER TABLE "app"."a" ALTER COLUMN "b" SET DATA TYPE text;',
    'ALTER TABLE "app"."a" ALTER "b" TYPE text;',
    'ALTER TABLE "app"."a" ALTER COLUMN "b" SET NOT NULL;',
    'ALTER TABLE "app"."a" ADD COLUMN "b" text NOT NULL;',
    'ALTER TABLE "app"."a" ADD COLUMN "c" integer DEFAULT 1 NOT NULL, ADD COLUMN "b" numeric(8, 2) NOT NULL;',
    'DO $$ BEGIN DELETE FROM "app"."a"; END $$;',
    'REVOKE SELECT ON "app"."a" FROM reader;',
  ]) {
    expect({ sql, found: messages(sql).length }).toEqual({ sql, found: 1 })
    const reason = '-- safe-to-release: nothing released has read this since 0.170.0\n'
    expect({ sql, found: messages(reason + sql) }).toEqual({ sql, found: [] })
    expect(messages('-- safe-to-release: yes\n' + sql)).toHaveLength(1)
  }
})

test('a statement that cannot run in the release transaction is refused, reason or not', () => {
  const sql = 'CREATE INDEX CONCURRENTLY "a_idx" ON "app"."a" ("b");'
  expect(messages(sql)).toHaveLength(1)
  expect(messages(`-- safe-to-release: built out of band on every database\n${sql}`)).toHaveLength(
    1
  )
})

test('a finding names the line its statement starts on', () => {
  const sql = '-- first\nSELECT 1;--> statement-breakpoint\n\nDROP TABLE "app"."a";\n'
  expect(checkMigration('m.sql', sql)).toEqual([
    { file: 'm.sql', line: 4, message: 'drops something the running version may still use' },
  ])
})

test('it reads the migrations that already did this as risky, and guards everything after the last live one', () => {
  for (const tag of [
    '0030_rooms-become-projects',
    '0073_drop_message_body_text',
    '0076_drop_remote_host',
  ])
    expect(messages(readFileSync(join(drizzle, `${tag}.sql`), 'utf8')).length).toBeGreaterThan(0)
  const journal = readFileSync(join(drizzle, 'meta/_journal.json'), 'utf8')
  for (const tag of guardedTags(journal))
    expect(checkMigration(tag, readFileSync(join(drizzle, `${tag}.sql`), 'utf8'))).toEqual([])
  expect(guardedTags('{"entries":[{"tag":"0100_agent_prompt_ids"},{"tag":"0101_next"}]}')).toEqual([
    '0101_next',
  ])
  expect(() => guardedTags('{"entries":[]}')).toThrow(LAST_UNGUARDED)
})

import { describe, expect, test } from 'bun:test'

import { directFixtureUrl, withFixtureSession, type FixtureSql } from '../fixtures/fixture-session'

const connectionUrl = process.env.DATABASE_URL
const fixtureSchema = 'pg_temp'

const migrationSql = (file: string) =>
  Bun.file(new URL(`../../drizzle/${file}`, import.meta.url)).text()

/**
 * Today's messages table as it stood before 0073, in this session only: the plaintext column, the
 * body check and re-seal index that still name it, and the re-seal ledger. The reviewed SQL then runs against these copies.
 */
async function messagesBeforeDrop(client: FixtureSql) {
  const namespace = client(fixtureSchema)
  await client`create temporary table messages (like app.messages including defaults including identity including constraints)`
  await client`alter table ${namespace}.messages add column body_text text`
  await client`alter table ${namespace}.messages drop constraint messages_body_available_or_deleted`
  await client`alter table ${namespace}.messages add constraint messages_body_available_or_deleted check (deleted_at is not null or body_text is not null or body_content_ref_id is not null or body_sealed is not null or body_status is not null)`
  await client`create index messages_unsealed_body_idx on ${namespace}.messages (workspace_id, sequence) where body_text is not null and body_sealed is null`
  await client`create temporary table workspace_content_migrations (workspace_id uuid primary key, migrated_at timestamptz not null default now())`
}

/** Applies a migration's statements to the session's copies, as the migrator runs them. */
async function apply(client: FixtureSql, file: string, only?: (statement: string) => boolean) {
  const statements = (await migrationSql(file))
    .replaceAll('"app"', `"${fixtureSchema}"`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement && (!only || only(statement)))
  await client.begin(async (transaction) => {
    for (const statement of statements) await transaction.unsafe(statement)
  })
}

const sealed = (messageId: string) => ({
  workspaceId: 'cp-workspace',
  messageId,
  field: 'body',
  ckv: 1,
  nonce: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'c2VhbGVk',
})

describe.skipIf(!connectionUrl)('dropping plaintext message bodies', () => {
  test('0070 turns stored child status lines into statuses and leaves other text', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const namespace = client(fixtureSchema)
      await messagesBeforeDrop(client)
      await client`create temporary table lead_child_publications (like app.lead_child_publications including defaults)`
      const workspaceId = crypto.randomUUID()
      const channelId = crypto.randomUUID()
      const senderId = crypto.randomUUID()
      const published = crypto.randomUUID()
      const unpublished = crypto.randomUUID()
      // Rows written before 0070 held a child's status as text; only a publication receipt makes
      // the line a status, so the same line elsewhere stays text.
      await client`insert into ${namespace}.messages (id,workspace_id,channel_id,sender_kind,sender_user_id,body_text,idempotency_key,create_payload_hash) values (${published},${workspaceId},${channelId},'user',${senderId},'Child researcher was cancelled.','published',${'a'.repeat(64)}), (${unpublished},${workspaceId},${channelId},'user',${senderId},'Child researcher completed.','unpublished',${'a'.repeat(64)})`
      await client`insert into ${namespace}.lead_child_publications (intent_id,delegation_id,child_execution_id,child_attempt_id,outcome_digest,message_id) values (${crypto.randomUUID()},${`dlg_${'0'.repeat(26)}`},${`exe_${'0'.repeat(26)}`},${`att_${'0'.repeat(26)}`},${'b'.repeat(64)},${published})`
      await apply(client, '0070_message_body_status.sql', (statement) =>
        statement.startsWith('UPDATE')
      )
      const rows = await client`select id, body_text, body_status from ${namespace}.messages`
      expect(rows.find((row) => row.id === published)).toMatchObject({
        body_text: null,
        body_status: { kind: 'lead_child', role: 'researcher', state: 'cancelled' },
      })
      expect(rows.find((row) => row.id === unpublished)).toMatchObject({
        body_text: 'Child researcher completed.',
        body_status: null,
      })
    })
  })

  test('0073 deletes plaintext bodies without refusing and drops the column', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const namespace = client(fixtureSchema)
      await messagesBeforeDrop(client)
      const workspaceId = crypto.randomUUID()
      const channelId = crypto.randomUUID()
      const senderId = crypto.randomUUID()
      const sealedId = crypto.randomUUID()
      const unsealedId = crypto.randomUUID()
      const replyId = crypto.randomUUID()
      await client`insert into ${namespace}.messages (id,workspace_id,channel_id,sender_kind,sender_user_id,body_sealed,idempotency_key,create_payload_hash) values (${sealedId},${workspaceId},${channelId},'user',${senderId},${client.json(sealed(sealedId))},'sealed',${'a'.repeat(64)})`
      await client`insert into ${namespace}.messages (id,workspace_id,channel_id,sender_kind,sender_user_id,body_text,idempotency_key,create_payload_hash) values (${unsealedId},${workspaceId},${channelId},'user',${senderId},'Still plaintext','unsealed',${'a'.repeat(64)})`
      await client`insert into ${namespace}.messages (id,workspace_id,channel_id,sender_kind,sender_user_id,body_sealed,reply_to_message_id,idempotency_key,create_payload_hash) values (${replyId},${workspaceId},${channelId},'user',${senderId},${client.json(sealed(replyId))},${unsealedId},'reply',${'a'.repeat(64)})`

      // Plaintext is not migrated: the migration applies, and the plaintext message is deleted.
      await apply(client, '0073_drop_message_body_text.sql')
      const columns =
        await client`select column_name from information_schema.columns where table_schema = pg_my_temp_schema()::regnamespace::text and table_name = 'messages' and column_name = 'body_text'`
      expect(columns).toHaveLength(0)
      const rows =
        await client`select id, deleted_at, version, body_sealed, reply_to_message_id from ${namespace}.messages order by id`
      expect(rows).toHaveLength(3)
      const byId = new Map(rows.map((row) => [row.id, row]))
      expect(byId.get(unsealedId)?.deleted_at).not.toBeNull()
      expect(byId.get(unsealedId)?.version).toBe(2)
      expect(byId.get(sealedId)?.deleted_at).toBeNull()
      expect(byId.get(sealedId)?.version).toBe(1)
      expect(byId.get(sealedId)?.body_sealed).toEqual(sealed(sealedId))
      expect(byId.get(replyId)?.reply_to_message_id).toBe(unsealedId)

      // A message must still carry a body, a status, a content ref, or a tombstone.
      await expect(
        client`insert into ${namespace}.messages (workspace_id,channel_id,sender_kind,sender_user_id,idempotency_key,create_payload_hash) values (${workspaceId},${channelId},'user',${senderId},'empty',${'a'.repeat(64)})`
      ).rejects.toThrow('messages_body_available_or_deleted')
    })
  })
})

import { describe, expect, test } from 'bun:test'

import { directFixtureUrl, withFixtureSession, type FixtureSql } from '../fixtures/fixture-session'

const connectionUrl = process.env.DATABASE_URL
const fixtureSchema = 'pg_temp'

const migrationSql = (file: string) =>
  Bun.file(new URL(`../../drizzle/${file}`, import.meta.url)).text()

/**
 * The runtime node tables as they stood before 0076, in this session only: the two enums that
 * still name remote_host and agent_hq_cloud, the node and challenge tables, the exchange
 * credentials, the attempts with their node-matches-location check, and the retention receipts.
 * Only the columns this test writes are kept; the foreign keys keep the delete rules of the
 * originals (receipts and attempts restrict a node's deletion, keys and challenges cascade).
 */
async function runtimeNodesBeforeDrop(client: FixtureSql) {
  await client`create type pg_temp.runtime_node_kind as enum ('local_device', 'remote_host')`
  await client`create type pg_temp.task_execution_location_kind as enum ('local_device', 'remote_host', 'agent_hq_cloud')`
  await client`create temporary table runtime_nodes (id uuid primary key, workspace_id uuid not null, kind pg_temp.runtime_node_kind not null, display_name text not null, unique (workspace_id, id))`
  await client`create temporary table runtime_node_keys (id uuid primary key, runtime_node_id uuid not null references runtime_nodes (id) on delete cascade)`
  await client`create temporary table runtime_node_challenges (id uuid primary key, runtime_node_id uuid references runtime_nodes (id) on delete cascade, kind pg_temp.runtime_node_kind not null)`
  await client`create temporary table runtime_node_exchange_credentials (id uuid primary key, challenge_id uuid not null references runtime_node_challenges (id) on delete cascade)`
  await client`create temporary table task_execution_attempts (id uuid primary key, location_kind pg_temp.task_execution_location_kind not null, runtime_node_id uuid references runtime_nodes (id) on delete restrict, constraint task_execution_attempts_node_matches_location check (location_kind = 'agent_hq_cloud' and runtime_node_id is null or location_kind <> 'agent_hq_cloud' and runtime_node_id is not null))`
  await client`create temporary table artifacts (id uuid primary key, location_type text not null, runtime_node_id text)`
  await client`create temporary table message_artifact_references (id uuid primary key, artifact_id uuid not null references artifacts (id) on delete restrict)`
  await client`create temporary table retention_cleanup_receipts (id uuid primary key, workspace_id uuid not null, runtime_node_id uuid not null, foreign key (workspace_id, runtime_node_id) references runtime_nodes (workspace_id, id))`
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

describe.skipIf(!connectionUrl)('dropping the remote host and cloud execution locations', () => {
  test('0076 deletes remote host rows in dependency order and keeps everything else', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const namespace = client(fixtureSchema)
      await runtimeNodesBeforeDrop(client)
      const workspaceId = crypto.randomUUID()
      const [localNode, remoteNode] = [crypto.randomUUID(), crypto.randomUUID()]
      const [localChallenge, remoteChallenge, strayChallenge] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ]
      const [localAttempt, remoteNodeAttempt, remoteLocationAttempt, cloudAttempt] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ]
      const [localReceipt, remoteReceipt] = [crypto.randomUUID(), crypto.randomUUID()]
      await client`insert into ${namespace}.runtime_nodes (id, workspace_id, kind, display_name) values (${localNode}, ${workspaceId}, 'local_device', 'laptop'), (${remoteNode}, ${workspaceId}, 'remote_host', 'server')`
      await client`insert into ${namespace}.runtime_node_keys (id, runtime_node_id) values (${crypto.randomUUID()}, ${localNode}), (${crypto.randomUUID()}, ${remoteNode})`
      await client`insert into ${namespace}.runtime_node_challenges (id, runtime_node_id, kind) values (${localChallenge}, ${localNode}, 'local_device'), (${remoteChallenge}, ${remoteNode}, 'remote_host'), (${strayChallenge}, null, 'remote_host')`
      await client`insert into ${namespace}.runtime_node_exchange_credentials (id, challenge_id) values (${crypto.randomUUID()}, ${remoteChallenge}), (${crypto.randomUUID()}, ${localChallenge})`
      await client`insert into ${namespace}.task_execution_attempts (id, location_kind, runtime_node_id) values (${localAttempt}, 'local_device', ${localNode}), (${remoteNodeAttempt}, 'local_device', ${remoteNode}), (${remoteLocationAttempt}, 'remote_host', ${localNode}), (${cloudAttempt}, 'agent_hq_cloud', null)`
      await client`insert into ${namespace}.retention_cleanup_receipts (id, workspace_id, runtime_node_id) values (${localReceipt}, ${workspaceId}, ${localNode}), (${remoteReceipt}, ${workspaceId}, ${remoteNode})`

      const [localArtifact, remoteArtifact, storedArtifact] = [
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
      ]
      await client`insert into ${namespace}.artifacts (id, location_type, runtime_node_id) values (${localArtifact}, 'runtime_node', ${localNode}), (${remoteArtifact}, 'runtime_node', ${remoteNode}), (${storedArtifact}, 'object_store', null)`
      await client`insert into ${namespace}.message_artifact_references (id, artifact_id) values (${crypto.randomUUID()}, ${localArtifact}), (${crypto.randomUUID()}, ${remoteArtifact})`

      // No refusal: the migration runs to the end with every kind of blocking row present.
      await apply(client, '0076_drop_remote_host.sql')

      expect(await client`select id from ${namespace}.runtime_nodes`).toEqual([{ id: localNode }])
      expect(await client`select runtime_node_id from ${namespace}.runtime_node_keys`).toEqual([
        { runtime_node_id: localNode },
      ])
      expect(await client`select id from ${namespace}.runtime_node_challenges`).toEqual([
        { id: localChallenge },
      ])
      expect(await client`select id from ${namespace}.task_execution_attempts`).toEqual([
        { id: localAttempt },
      ])
      expect(await client`select id from ${namespace}.retention_cleanup_receipts`).toEqual([
        { id: localReceipt },
      ])
      // The artifact stored on the removed node goes with its reference; the others are untouched.
      expect(await client`select id from ${namespace}.artifacts order by location_type`).toEqual([
        { id: storedArtifact },
        { id: localArtifact },
      ])
      expect(
        await client`select artifact_id from ${namespace}.message_artifact_references`
      ).toEqual([{ artifact_id: localArtifact }])
      expect(
        await client`select count(*)::int as tables from pg_class where relname = 'runtime_node_exchange_credentials' and relnamespace = pg_my_temp_schema()`
      ).toEqual([{ tables: 0 }])

      // The kinds are narrowed: the removed values are no longer accepted, the kept one is.
      await expect(
        client`insert into ${namespace}.runtime_nodes (id, workspace_id, kind, display_name) values (${crypto.randomUUID()}, ${workspaceId}, 'remote_host', 'again')`
      ).rejects.toThrow()
      await expect(
        client`insert into ${namespace}.task_execution_attempts (id, location_kind, runtime_node_id) values (${crypto.randomUUID()}, 'agent_hq_cloud', null)`
      ).rejects.toThrow()
      await expect(
        client`insert into ${namespace}.task_execution_attempts (id, location_kind, runtime_node_id) values (${crypto.randomUUID()}, 'local_device', null)`
      ).rejects.toThrow()
    })
  })

  test('0076 runs on tables with no remote host rows', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const namespace = client(fixtureSchema)
      await runtimeNodesBeforeDrop(client)
      await apply(client, '0076_drop_remote_host.sql')
      expect(await client`select id from ${namespace}.runtime_nodes`).toEqual([])
    })
  })
})

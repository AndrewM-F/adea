import { expect, test } from 'bun:test'
import { getTableConfig, PgDialect, type PgTable } from 'drizzle-orm/pg-core'

import { agentMemory, agentModelProfiles } from '../../src/schema/agent-memory'

function references(table: PgTable) {
  return Object.fromEntries(
    getTableConfig(table).foreignKeys.map((key) => {
      const { columns, foreignColumns } = key.reference()
      return [
        columns[0]!.name,
        [getTableConfig(foreignColumns[0]!.table).name, foreignColumns[0]!.name, key.onDelete],
      ]
    })
  )
}

test('memory ownership cannot outlive its workspace, agent or owner', () => {
  expect(references(agentMemory)).toEqual({
    workspace_id: ['workspaces', 'id', 'cascade'],
    agent_id: ['agents', 'id', 'cascade'],
    owner_user_id: ['users', 'id', 'cascade'],
    source_channel_id: ['channels', 'id', 'set null'],
  })
})

test('memory review tombstones cannot retain sealed text', () => {
  const config = getTableConfig(agentMemory)
  const check = config.checks.find(({ name }) => name === 'agent_memory_text_matches_status')!
  const sql = new PgDialect().sqlToQuery(check.value).sql
  expect(sql).toContain("in ('pending', 'active')")
  expect(sql).toContain('= ("app"."agent_memory"."text_sealed" is not null)')
  expect(config.checks.map(({ name }) => name)).toContain('agent_memory_revision_positive')
})

test('model profiles remain workspace-bound while the author can be removed', () => {
  expect(references(agentModelProfiles)).toEqual({
    workspace_id: ['workspaces', 'id', 'cascade'],
    created_by_user_id: ['users', 'id', 'set null'],
  })
  const names = getTableConfig(agentModelProfiles).indexes.map(({ config }) => [
    config.name,
    config.unique,
  ])
  expect(names).toContainEqual(['agent_model_profiles_workspace_name_unique', true])
})

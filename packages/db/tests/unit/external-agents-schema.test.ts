import { expect, test } from 'bun:test'
import { getTableConfig } from 'drizzle-orm/pg-core'

import {
  externalAgentProjection,
  externalAgentProjectionFromJoin,
} from '../../src/external-agent-projection'
import {
  externalAgentBindings,
  externalAgentConnections,
  externalAgentDeliveries,
  externalAgentOAuthClients,
  externalAgentOAuthGrants,
  externalAgentReplies,
  externalAgentSubscriptions,
} from '../../src/schema/external-agents'

test('external agent tables scope retries and cascade only with the owning records', () => {
  const cases = [
    [externalAgentConnections, ['users'], ['external_agent_connections_token_unique']],
    [
      externalAgentDeliveries,
      ['external_agent_connections'],
      ['external_agent_deliveries_key_unique', 'external_agent_deliveries_claim_unique'],
    ],
    [
      externalAgentReplies,
      ['external_agent_connections', 'external_agent_deliveries'],
      ['external_agent_replies_reply_unique'],
    ],
    [externalAgentOAuthClients, [], []],
    [
      externalAgentOAuthGrants,
      ['external_agent_connections', 'external_agent_oauth_clients'],
      ['external_agent_oauth_grants_token_unique'],
    ],
    [externalAgentSubscriptions, ['external_agent_connections'], []],
  ] as const
  for (const [table, parents, uniqueNames] of cases) {
    const config = getTableConfig(table)
    expect(config.schema).toBe('app')
    expect(
      config.foreignKeys.map((fk) => {
        expect(fk.onDelete).toBe('cascade')
        return getTableConfig(fk.reference().foreignTable).name
      })
    ).toEqual([...parents])
    expect(config.uniqueConstraints.map((key) => key.name)).toEqual([...uniqueNames])
    expect(config.checks.length).toBeGreaterThan(0)
  }
  const replyColumns = getTableConfig(externalAgentReplies).columns.map(({ name }) => name)
  expect(replyColumns).toContain('sealed')
  expect(replyColumns).not.toContain('body')
  const grantColumns = getTableConfig(externalAgentOAuthGrants).columns.map(({ name }) => name)
  expect(grantColumns).toContain('token_digest')
  expect(grantColumns).not.toContain('token')
})

test('an external agent binding is one link to one workspace agent, gone with any of the three', () => {
  const config = getTableConfig(externalAgentBindings)
  expect(config.schema).toBe('app')
  expect(config.name).toBe('external_agent_bindings')
  expect(
    config.foreignKeys.map((fk) => {
      expect(fk.onDelete).toBe('cascade')
      return getTableConfig(fk.reference().foreignTable).name
    })
  ).toEqual(['agents', 'workspaces', 'external_agent_connections'])
  expect(config.uniqueConstraints.map((key) => key.name)).toEqual([
    'external_agent_bindings_connection_unique',
  ])
  const columns = Object.fromEntries(config.columns.map((column) => [column.name, column]))
  expect(Object.keys(columns)).toEqual([
    'agent_id',
    'workspace_id',
    'connection_id',
    'setup_done',
    'created_at',
    'updated_at',
  ])
  expect(columns.agent_id!.primary).toBe(true)
  expect(columns.setup_done!.notNull).toBe(true)
  expect(columns.setup_done!.default).toBe(false)
})

test('migration 0089 creates the binding table with its cascades and one binding per link', async () => {
  const sql = await Bun.file(
    new URL('../../drizzle/0089_external_agent_bindings.sql', import.meta.url)
  ).text()
  expect(sql).toContain('CREATE TABLE "app"."external_agent_bindings"')
  expect(sql).toContain('"agent_id" uuid PRIMARY KEY NOT NULL')
  expect(sql).toContain('"setup_done" boolean DEFAULT false NOT NULL')
  expect(sql).toContain(
    'CONSTRAINT "external_agent_bindings_connection_unique" UNIQUE("connection_id")'
  )
  for (const parent of ['agents', 'workspaces', 'external_agent_connections'])
    expect(sql).toMatch(new RegExp(`REFERENCES "app"\\."${parent}"\\("id"\\) ON DELETE cascade`))
  const journal = (await Bun.file(
    new URL('../../drizzle/meta/_journal.json', import.meta.url)
  ).json()) as { entries: { idx: number; tag: string }[] }
  expect(journal.entries.find((entry) => entry.idx === 89)?.tag).toBe(
    '0089_external_agent_bindings'
  )
})

test('a bound agent shows its link, its setup, its owner and group support in a signed-in workspace', () => {
  for (const provider of ['grok_bot', 'openai_dot'] as const)
    expect(
      externalAgentProjection({ provider, state: 'ready', setupDone: true, ownerUserId: 'u-owner' })
    ).toEqual({
      provider,
      state: 'ready',
      webhookSet: true,
      sharedContext: true,
      groups: true,
      ownerUserId: 'u-owner',
    })
  expect(
    externalAgentProjection({
      provider: 'grok_bot',
      state: 'revoked',
      setupDone: false,
      ownerUserId: 'u-owner',
    })
  ).toMatchObject({ state: 'revoked', webhookSet: false, groups: true })
})

test('a joined row projects only when the agent has a binding', () => {
  expect(
    externalAgentProjectionFromJoin({
      provider: 'openai_dot',
      state: 'ready',
      setupDone: false,
      ownerUserId: 'u-owner',
    })
  ).toMatchObject({ provider: 'openai_dot', state: 'ready', webhookSet: false, groups: true })
  expect(
    externalAgentProjectionFromJoin({
      provider: null,
      state: null,
      setupDone: null,
      ownerUserId: null,
    })
  ).toBeUndefined()
})

import { expect, test } from 'bun:test'
import { getTableConfig } from 'drizzle-orm/pg-core'
import {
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

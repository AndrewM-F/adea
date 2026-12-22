import { expect, test } from 'bun:test'
import { drizzle } from 'drizzle-orm/pg-proxy'

import { listAgentModelProfiles } from '../../src/agent-model-profiles'
import type { AgentHqDatabase } from '../../src/connection'

// A subquery's columns lose their table inside a one-table select, so the count compared an
// Agent's profile with the Agent's own id and "No agents use it" showed for a profile in use.
test('a profile’s Agents are counted by matching their profile to its id', async () => {
  const statements: string[] = []
  const database = drizzle(async (text) => {
    statements.push(text)
    return { rows: statements.length === 1 ? [['membership']] : [] }
  })
  await listAgentModelProfiles(database as unknown as AgentHqDatabase, 'workspace', {
    userId: 'user',
  } as never)
  expect(statements).toHaveLength(2)
  expect(statements[1]).toContain('"agents"."model_profile_id" = "app"."agent_model_profiles"."id"')
})

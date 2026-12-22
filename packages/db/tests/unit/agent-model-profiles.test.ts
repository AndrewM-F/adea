import { expect, test } from 'bun:test'
import { drizzle } from 'drizzle-orm/pg-proxy'

import {
  AgentModelProfileConflictError,
  listAgentModelProfiles,
} from '../../src/agent-model-profile-list'
import type { AgentHqDatabase } from '../../src/connection'

// A subquery's columns lose their table inside a one-table select, so the count compared an
// Agent's profile with the Agent's own id and "No agents use it" showed for a profile in use.
test('a profile’s Agents are counted by matching their profile to its id', async () => {
  const statements: string[] = []
  const at = '2026-12-22 16:00:00+00'
  const profile = ['profile', 'workspace', 'Fast', 'conn_1', 'model-a', null, 3, 'user', at, at]
  const database = drizzle(async (text) => {
    statements.push(text)
    return { rows: statements.length === 1 ? [['membership']] : [[...profile, 2]] }
  })
  const listed = await listAgentModelProfiles(database as unknown as AgentHqDatabase, 'workspace', {
    userId: 'user',
  } as never)
  expect(statements).toHaveLength(2)
  expect(statements[1]).toContain('"agents"."model_profile_id" = "app"."agent_model_profiles"."id"')
  expect(listed).toEqual([
    {
      id: 'profile',
      name: 'Fast',
      connectionRef: 'conn_1',
      providerModel: 'model-a',
      thinkingLevel: null,
      revision: 3,
      agentCount: 2,
      updatedAt: '2026-12-22T16:00:00.000Z',
    },
  ])
})

test('a person outside the workspace reads no profiles', async () => {
  const statements: string[] = []
  const database = drizzle(async (text) => {
    statements.push(text)
    return { rows: [] }
  })
  await expect(
    listAgentModelProfiles(database as unknown as AgentHqDatabase, 'workspace', {
      userId: 'stranger',
    } as never)
  ).rejects.toBeInstanceOf(AgentModelProfileConflictError)
  expect(statements).toHaveLength(1)
})

// Reads a workspace's model profiles (adea#437). Kept apart from the writes in
// `agent-model-profiles.ts`, so the unit test loads only this module and not the Agent store.
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, asc, eq, ne, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { agentModelProfiles, agents, workspaceMemberships } from './schema'

export const AGENT_MODEL_PROFILE_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
export type AgentModelProfileThinkingLevel = (typeof AGENT_MODEL_PROFILE_THINKING_LEVELS)[number]

export type AgentModelProfileRecord = Readonly<{
  id: string
  name: string
  connectionRef: string
  providerModel: string
  thinkingLevel: AgentModelProfileThinkingLevel | null
  revision: number
  /** How many of the workspace's Agents run with it. */
  agentCount: number
  updatedAt: string
}>

/** The profile is gone or changed since the person opened it. */
export class AgentModelProfileConflictError extends Error {
  override readonly name = 'AgentModelProfileConflictError'
}

/** Refuses a person who is not a member of the workspace. */
export async function requireAgentModelProfileMember(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  const [row] = await database
    .select({ id: workspaceMemberships.id })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .limit(1)
  if (!row) throw new AgentModelProfileConflictError('Workspace unavailable')
}

/** The workspace's profiles by name, with how many Agents use each. */
export async function listAgentModelProfiles(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef
): Promise<readonly AgentModelProfileRecord[]> {
  await requireAgentModelProfileMember(database, workspaceId, principal)
  // A join, not a subquery: Drizzle leaves the table off columns inside a one-table select's `sql`,
  // so a subquery compared `model_profile_id` with the Agent's own id and always counted none.
  const rows = await database
    .select({ profile: agentModelProfiles, agentCount: sql<number>`count(${agents.id})::int` })
    .from(agentModelProfiles)
    .leftJoin(
      agents,
      and(eq(agents.modelProfileId, agentModelProfiles.id), ne(agents.lifecycleState, 'archived'))
    )
    .where(eq(agentModelProfiles.workspaceId, workspaceId))
    .groupBy(agentModelProfiles.id)
    .orderBy(asc(sql`lower(${agentModelProfiles.name})`), asc(agentModelProfiles.id))
  return rows.map(({ profile, agentCount }) =>
    Object.freeze({
      id: profile.id,
      name: profile.name,
      connectionRef: profile.connectionRef,
      providerModel: profile.providerModel,
      thinkingLevel: (profile.thinkingLevel as AgentModelProfileThinkingLevel | null) ?? null,
      revision: profile.revision,
      agentCount,
      updatedAt: profile.updatedAt.toISOString(),
    })
  )
}

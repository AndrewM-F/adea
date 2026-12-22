// Named model and effort choices an Agent can run with in a signed-in workspace (adea#437). A
// profile names a model on the workspace's machine and an optional effort; it never holds a key,
// a permission, memory or history. An Agent picks one (`agents.model_profile_id`).
import type { AgentSummary, UserPrincipalRef } from '@adea-ai/types'
import { and, eq, sql } from 'drizzle-orm'

import {
  AgentModelProfileConflictError,
  listAgentModelProfiles,
  requireAgentModelProfileMember,
  type AgentModelProfileRecord,
  type AgentModelProfileThinkingLevel,
} from './agent-model-profile-list'
import { getAgentForUser } from './agents'
import type { AgentHqDatabase } from './connection'
import { agentModelProfiles, agents } from './schema'

export {
  AGENT_MODEL_PROFILE_THINKING_LEVELS,
  AgentModelProfileConflictError,
  listAgentModelProfiles,
  type AgentModelProfileRecord,
  type AgentModelProfileThinkingLevel,
} from './agent-model-profile-list'

const AGENT_MODEL_PROFILES_MAX = 50

export type AgentModelProfileInput = Readonly<{
  name: string
  connectionRef: string
  providerModel: string
  thinkingLevel: AgentModelProfileThinkingLevel | null
}>

/** Another profile in the workspace has this name. */
export class AgentModelProfileNameTakenError extends Error {
  override readonly name = 'AgentModelProfileNameTakenError'
}
export class AgentModelProfileLimitError extends Error {
  override readonly name = 'AgentModelProfileLimitError'
}

const uniqueViolation = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { code?: unknown }).code === '23505' ||
    (error as { cause?: { code?: unknown } }).cause?.code === '23505')

export async function createAgentModelProfile(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: AgentModelProfileInput
): Promise<readonly AgentModelProfileRecord[]> {
  await requireAgentModelProfileMember(database, workspaceId, principal)
  const [count] = await database
    .select({ count: sql<number>`count(*)::int` })
    .from(agentModelProfiles)
    .where(eq(agentModelProfiles.workspaceId, workspaceId))
  if ((count?.count ?? 0) >= AGENT_MODEL_PROFILES_MAX)
    throw new AgentModelProfileLimitError('Too many profiles')
  try {
    await database.insert(agentModelProfiles).values({
      workspaceId,
      name: input.name,
      connectionRef: input.connectionRef,
      providerModel: input.providerModel,
      thinkingLevel: input.thinkingLevel,
      createdByUserId: principal.userId,
    })
  } catch (error) {
    if (uniqueViolation(error)) throw new AgentModelProfileNameTakenError('Name taken')
    throw error
  }
  return listAgentModelProfiles(database, workspaceId, principal)
}

/** Saves a profile at the revision the person opened; its Agents' next turns use it. */
export async function updateAgentModelProfile(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  profileId: string,
  input: AgentModelProfileInput & Readonly<{ expectedRevision: number }>
): Promise<readonly AgentModelProfileRecord[]> {
  await requireAgentModelProfileMember(database, workspaceId, principal)
  let row: { id: string } | undefined
  try {
    ;[row] = await database
      .update(agentModelProfiles)
      .set({
        name: input.name,
        connectionRef: input.connectionRef,
        providerModel: input.providerModel,
        thinkingLevel: input.thinkingLevel,
        revision: sql`${agentModelProfiles.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentModelProfiles.id, profileId),
          eq(agentModelProfiles.workspaceId, workspaceId),
          eq(agentModelProfiles.revision, input.expectedRevision)
        )
      )
      .returning({ id: agentModelProfiles.id })
  } catch (error) {
    if (uniqueViolation(error)) throw new AgentModelProfileNameTakenError('Name taken')
    throw error
  }
  if (!row) throw new AgentModelProfileConflictError('Profile changed')
  return listAgentModelProfiles(database, workspaceId, principal)
}

/** Deletes a profile; the Agents that used it run with the workspace default from their next turn. */
export async function deleteAgentModelProfile(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  profileId: string
): Promise<readonly AgentModelProfileRecord[]> {
  await requireAgentModelProfileMember(database, workspaceId, principal)
  await database
    .delete(agentModelProfiles)
    .where(
      and(eq(agentModelProfiles.id, profileId), eq(agentModelProfiles.workspaceId, workspaceId))
    )
  return listAgentModelProfiles(database, workspaceId, principal)
}

/**
 * Picks the profile an Agent runs with, or the workspace default (`null`). The profile must be one
 * of the same workspace's. Answers the Agent as the person sees it.
 */
export async function setAgentModelProfile(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  modelProfileId: string | null
): Promise<AgentSummary> {
  const agent = await getAgentForUser(database, workspaceId, agentId, principal)
  if (!agent || agent.external) throw new AgentModelProfileConflictError('Agent unavailable')
  if (modelProfileId !== null) {
    const [profile] = await database
      .select({ id: agentModelProfiles.id })
      .from(agentModelProfiles)
      .where(
        and(
          eq(agentModelProfiles.id, modelProfileId),
          eq(agentModelProfiles.workspaceId, workspaceId)
        )
      )
      .limit(1)
    if (!profile) throw new AgentModelProfileConflictError('Profile unavailable')
  }
  await database
    .update(agents)
    .set({ modelProfileId, updatedAt: new Date() })
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)))
  const updated = await getAgentForUser(database, workspaceId, agentId, principal)
  if (!updated) throw new AgentModelProfileConflictError('Agent unavailable')
  return updated
}

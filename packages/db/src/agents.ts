import { DEVICE_LEAD_PROFILE_PIN, type AgentSummary, type UserPrincipalRef } from '@adea-ai/types'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { AgentPersonaPolicyError, decideAgentPersonaChange } from './agent-persona-policy'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { isEntityId } from './entity-id'
import {
  type ExternalAgentProjection,
  externalAgentProjectionFromJoin,
} from './external-agent-projection'
import {
  requireProjectAccessScope,
  resolveProjectAccessScope,
  visibleProjectCondition,
} from './project-access'
import {
  agents,
  externalAgentBindings,
  externalAgentConnections,
  projects,
  workspaceMemberships,
  workspaces,
} from './schema'
import { appendWorkspaceEvent } from './transactions'
import { isWorkspaceMember } from './workspace-membership'

type AgentCreateInput = Readonly<{
  avatarRef?: string
  characterRef?: string
  name: string
  presentationMetadata?: Readonly<Record<string, string>>
  profileId: string
  profileVersion: string
  roleSummary?: string
  projectId?: string
  /** Makes the agent as a draft that takes no turns until it is enabled (adea#443). */
  draft?: boolean
  /** The request's Idempotency-Key: the same key answers the agent it already made. */
  creationKey?: string
}>

/** Enable was asked of an agent that is neither a draft nor already on (archived, in error). */
export class AgentNotDraftError extends Error {
  constructor() {
    super('Agent is not a draft')
    this.name = 'AgentNotDraftError'
  }
}

type AgentPresentationInput = Readonly<{
  avatarRef?: string | null
  characterRef?: string | null
  /** The Agent revision the editor opened; a stale opening conflicts instead of overwriting. */
  expectedRevision: number
  name?: string
  presentationMetadata?: Readonly<Record<string, string>>
  roleSummary?: string | null
}>

type AgentProjectInput = Readonly<{
  expectedRevision: number
  projectId: string | null
}>

/**
 * The columns a read joins in for an agent bound to an external-agent link; every one is null for
 * any other agent.
 */
const externalBindingColumns = {
  provider: externalAgentConnections.provider,
  state: externalAgentConnections.state,
  setupDone: externalAgentBindings.setupDone,
  ownerUserId: externalAgentConnections.userId,
}

/** The external-agent projection for one agent, read inside the caller's transaction. */
export async function externalProjectionFor(
  database: AgentHqDatabase | AgentHqTransaction,
  agentId: string
): Promise<ExternalAgentProjection | undefined> {
  const [row] = await database
    .select(externalBindingColumns)
    .from(externalAgentBindings)
    .innerJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentBindings.connectionId)
    )
    .where(eq(externalAgentBindings.agentId, agentId))
    .limit(1)
  return row ? externalAgentProjectionFromJoin(row) : undefined
}

export function summary(
  row: typeof agents.$inferSelect,
  external?: ExternalAgentProjection
): AgentSummary {
  return Object.freeze({
    ...(external ? { external } : {}),
    ...(row.avatarRef ? { avatarRef: row.avatarRef } : {}),
    ...(row.characterRef ? { characterRef: row.characterRef } : {}),
    createdAt: row.createdAt.toISOString(),
    id: row.id,
    isWorkspaceLead: row.isWorkspaceLead,
    // The same rule in SQL is `runsOnDevice`, which decides.
    ...(!row.isWorkspaceLead &&
    !external &&
    !row.projectId &&
    row.profileId === DEVICE_LEAD_PROFILE_PIN.profileId
      ? { runsLeadTurns: true }
      : {}),
    lifecycleState: row.lifecycleState,
    name: row.name,
    presentationMetadata: Object.freeze(row.presentationMetadata as Record<string, string>),
    profile: Object.freeze({
      id: row.profileId,
      state: row.profileState,
      version: row.profileVersion,
      revision: row.profileRevision,
    }),
    revision: row.revision,
    ...(row.modelProfileId ? { modelProfileId: row.modelProfileId } : {}),
    ...(row.roleSummary ? { roleSummary: row.roleSummary } : {}),
    ...(row.projectId ? { projectId: row.projectId } : {}),
    updatedAt: row.updatedAt.toISOString(),
    workspaceId: row.workspaceId,
  })
}

async function requireMembership(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  if (!(await isWorkspaceMember(database, workspaceId, principal)))
    throw new Error('Agent unavailable')
}

async function requireActiveProject(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  projectId: string
) {
  const [project] = await database
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.workspaceId, workspaceId),
        eq(projects.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!project) throw new Error('Project unavailable')
}

export async function requireProfileManager(
  transaction: AgentHqTransaction,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  // Hold membership and workspace identity through commit, including role/archive races.
  const [membership] = await transaction
    .select({ role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMemberships.workspaceId))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId),
        isNull(workspaces.deletedAt)
      )
    )
    .for('share')
  if (!membership || !['owner', 'admin'].includes(membership.role))
    throw new Error('Agent unavailable')
}

function isAgentRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** What Customize edits: an Agent that is on, or an imported draft under review (adea#443). */
const editable = inArray(agents.lifecycleState, ['active', 'draft'])

/**
 * Lock the editable Agent row and accept the edit only when the editor opened the
 * current revision. Holding the row lock through commit serializes concurrent edits.
 */
async function lockAgentRevision(
  transaction: AgentHqTransaction,
  workspaceId: string,
  agentId: string,
  expectedRevision: number
): Promise<typeof agents.$inferSelect> {
  const [current] = await transaction
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), editable))
    .for('update')
  if (!current) throw new Error('Agent unavailable')
  if (current.revision !== expectedRevision) throw new AgentRevisionConflictError()
  return current
}

export async function createAgent(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: AgentCreateInput
): Promise<AgentSummary> {
  const creationKey = input.creationKey?.trim() || undefined
  if (creationKey && creationKey.length > 128) throw new Error('Agent creation key invalid')
  const made = (transaction: AgentHqTransaction) =>
    creationKey
      ? transaction
          .select()
          .from(agents)
          .where(and(eq(agents.workspaceId, workspaceId), eq(agents.creationKey, creationKey)))
          .limit(1)
          .then(([row]) => row)
      : Promise.resolve(undefined)
  return database.transaction(async (transaction) => {
    await requireProfileManager(transaction, workspaceId, principal)
    // A repeated submit answers the agent the first one made, never a second agent.
    const existing = await made(transaction)
    if (existing) return summary(existing)
    if (input.projectId) await requireActiveProject(transaction, workspaceId, input.projectId)
    const [created] = await transaction
      .insert(agents)
      .values({
        ...(input.draft ? { lifecycleState: 'draft' as const } : {}),
        ...(creationKey ? { creationKey } : {}),
        avatarRef: input.avatarRef?.trim() || null,
        characterRef: input.characterRef?.trim() || null,
        name: input.name.trim(),
        presentationMetadata: { ...input.presentationMetadata },
        profileId: input.profileId.trim(),
        profileVersion: input.profileVersion.trim(),
        roleSummary: input.roleSummary?.trim() || null,
        projectId: input.projectId ?? null,
        workspaceId,
      })
      .onConflictDoNothing()
      .returning()
    if (!created) {
      // The same submit, sent twice, committed first.
      const repeated = await made(transaction)
      if (!repeated) throw new Error('Agent creation failed')
      return summary(repeated)
    }
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.created',
      payload: { actorUserId: principal.userId, agentId: created.id },
      workspaceId,
    })
    return summary(created)
  })
}

/**
 * Provision identity only. No catalog lookup, model selection or inference occurs here.
 * The lead is pinned to the built-in Octy profile the device Pi host publishes, so a fresh
 * workspace's lead conversation resolves on the user's machine without a hosted catalog entry.
 */
export async function ensureWorkspaceLead(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef
): Promise<AgentSummary> {
  return database.transaction(async (transaction) => {
    // Serializes structural setup across callers, including first provisioning.
    const [workspace] = await transaction
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.deletedAt)))
      .for('no key update')
    if (!workspace) throw new Error('Agent unavailable')
    await requireProfileManager(transaction, workspaceId, principal)
    const [existing] = await transaction
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isWorkspaceLead, true)))
    if (existing) return summary(existing)
    const [created] = await transaction
      .insert(agents)
      .values({
        workspaceId,
        isWorkspaceLead: true,
        name: 'Octy',
        roleSummary: 'Your default lead. Coordinates work across your agents.',
        profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
        profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
        profileState: 'available',
      })
      .returning()
    if (!created) throw new Error('Agent creation failed')
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.created',
      payload: { actorUserId: principal.userId, agentId: created.id },
      workspaceId,
    })
    return summary(created)
  })
}

export async function getWorkspaceLeadForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef
): Promise<AgentSummary | null> {
  const [row] = await database
    .select({ agent: agents })
    .from(agents)
    .innerJoin(workspaces, and(eq(workspaces.id, agents.workspaceId), isNull(workspaces.deletedAt)))
    .innerJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, agents.workspaceId),
        eq(workspaceMemberships.userId, principal.userId)
      )
    )
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.isWorkspaceLead, true)))
    .limit(1)
  return row ? summary(row.agent) : null
}

/**
 * The workspace's agents one member may see. An agent of a members-only project the member is not
 * on is left out, as the account directory and the event stream leave it out (ADR 0012).
 */
export async function listAgentsForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeArchived?: boolean; includeDrafts?: boolean }> = {}
): Promise<AgentSummary[]> {
  const scope = await requireProjectAccessScope(
    database,
    workspaceId,
    principal,
    'Agent unavailable'
  )
  const rows = await database
    .select({ agent: agents, ...externalBindingColumns })
    .from(agents)
    .leftJoin(externalAgentBindings, eq(externalAgentBindings.agentId, agents.id))
    .leftJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentBindings.connectionId)
    )
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        visibleProjectCondition(agents.projectId, scope),
        ...(options.includeArchived
          ? []
          : [
              options.includeDrafts
                ? inArray(agents.lifecycleState, ['active', 'draft'])
                : eq(agents.lifecycleState, 'active'),
            ])
      )
    )
    .orderBy(asc(agents.name), asc(agents.id))
  return rows.map((row) => summary(row.agent, externalAgentProjectionFromJoin(row)))
}

export async function getAgentForUser(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  options: Readonly<{ includeArchived?: boolean }> = {}
): Promise<AgentSummary | null> {
  if (!isEntityId(agentId)) return null
  const scope = await resolveProjectAccessScope(database, workspaceId, principal.userId)
  if (!scope) return null
  const [row] = await database
    .select({ agent: agents, ...externalBindingColumns })
    .from(agents)
    .leftJoin(externalAgentBindings, eq(externalAgentBindings.agentId, agents.id))
    .leftJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentBindings.connectionId)
    )
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        visibleProjectCondition(agents.projectId, scope),
        ...(options.includeArchived ? [] : [eq(agents.lifecycleState, 'active')])
      )
    )
    .limit(1)
  return row ? summary(row.agent, externalAgentProjectionFromJoin(row)) : null
}

export async function assignAgentToProject(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  input: AgentProjectInput
): Promise<AgentSummary> {
  if (!isAgentRevision(input.expectedRevision)) throw new AgentRevisionConflictError()
  const { projectId } = input
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const current = await lockAgentRevision(
      transaction,
      workspaceId,
      agentId,
      input.expectedRevision
    )
    if (projectId) await requireActiveProject(transaction, workspaceId, projectId)
    const [updated] = await transaction
      .update(agents)
      .set({ projectId, revision: current.revision + 1, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), editable))
      .returning()
    if (!updated) throw new Error('Agent unavailable')
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.project_assigned',
      payload: { actorUserId: principal.userId, agentId, projectId },
      workspaceId,
    })
    return summary(updated, await externalProjectionFor(transaction, updated.id))
  })
}

export async function updateAgentPresentation(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  input: AgentPresentationInput
): Promise<AgentSummary> {
  if (!isAgentRevision(input.expectedRevision)) throw new AgentRevisionConflictError()
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const current = await lockAgentRevision(
      transaction,
      workspaceId,
      agentId,
      input.expectedRevision
    )
    const [updated] = await transaction
      .update(agents)
      .set({
        ...(input.avatarRef !== undefined ? { avatarRef: input.avatarRef?.trim() || null } : {}),
        ...(input.characterRef !== undefined
          ? { characterRef: input.characterRef?.trim() || null }
          : {}),
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.presentationMetadata !== undefined
          ? { presentationMetadata: { ...input.presentationMetadata } }
          : {}),
        ...(input.roleSummary !== undefined
          ? { roleSummary: input.roleSummary?.trim() || null }
          : {}),
        revision: current.revision + 1,
        updatedAt: new Date(),
      })
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), editable))
      .returning()
    if (!updated) throw new Error('Agent unavailable')
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.presentation_updated',
      payload: { actorUserId: principal.userId, agentId },
      workspaceId,
    })
    return summary(updated, await externalProjectionFor(transaction, updated.id))
  })
}

export async function changeAgentProfile(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    expectedRevision: number
    profileId: string
    profileState?: (typeof agents.$inferSelect)['profileState']
    profileVersion: string
  }>
): Promise<AgentSummary> {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
    throw new AgentProfileConflictError()
  return database.transaction(async (transaction) => {
    await requireProfileManager(transaction, workspaceId, principal)
    const [previous] = await transaction
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), editable))
      .for('update')
    if (!previous) throw new Error('Agent unavailable')
    if (previous.profileRevision !== input.expectedRevision) throw new AgentProfileConflictError()
    // A profile/persona change may never smuggle a structural field into the
    // write: the guard refuses project moves, lead designation, lifecycle
    // changes and revision rewrites before the UPDATE is issued.
    const persona = decideAgentPersonaChange({
      agent: {
        agentId: previous.id,
        workspaceId: previous.workspaceId,
        ...(previous.projectId ? { projectId: previous.projectId } : {}),
        isWorkspaceLead: previous.isWorkspaceLead,
        lifecycleState: previous.lifecycleState,
        profileRevision: previous.profileRevision,
      },
      authorizedWorkspaceId: workspaceId,
      expectedRevision: previous.profileRevision,
      change: input,
    })
    if (!persona.allowed) throw new AgentPersonaPolicyError(persona.reason)
    const [updated] = await transaction
      .update(agents)
      .set({
        profileId: persona.plan.profileId,
        profileState: input.profileState ?? 'available',
        profileVersion: persona.plan.profileVersion,
        profileRevision: persona.plan.nextProfileRevision,
        updatedAt: new Date(),
      })
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), editable))
      .returning()
    if (!updated) throw new Error('Agent unavailable')
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.profile_changed',
      payload: {
        actorUserId: principal.userId,
        agentId,
        profileId: updated.profileId,
        profileVersion: updated.profileVersion,
        previousProfileId: previous.profileId,
        previousProfileVersion: previous.profileVersion,
        profileRevision: updated.profileRevision,
      },
      workspaceId,
    })
    return summary(updated, await externalProjectionFor(transaction, updated.id))
  })
}

/** A presentation or placement edit was opened against a superseded Agent revision. */
export class AgentRevisionConflictError extends Error {
  constructor() {
    super('Agent changed; refresh and retry')
    this.name = 'AgentRevisionConflictError'
  }
}

export class AgentProfileConflictError extends Error {
  constructor() {
    super('Agent profile changed; refresh and retry')
    this.name = 'AgentProfileConflictError'
  }
}

export async function archiveAgent(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef
): Promise<void> {
  await database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    const [updated] = await transaction
      .update(agents)
      .set({ lifecycleState: 'archived', updatedAt: new Date() })
      .where(
        and(
          eq(agents.id, agentId),
          eq(agents.workspaceId, workspaceId),
          // Discard draft archives a draft the same way (adea#443).
          inArray(agents.lifecycleState, ['active', 'draft']),
          eq(agents.isWorkspaceLead, false)
        )
      )
      .returning({ id: agents.id })
    if (!updated) throw new Error('Agent unavailable')
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.archived',
      payload: { actorUserId: principal.userId, agentId },
      workspaceId,
    })
  })
}

/**
 * Turns a draft agent on (adea#443), against the revision the person reviewed. Only here does an
 * imported setup start to act: an agent already on answers as it is; anything else is refused.
 */
export async function enableAgent(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef,
  expectedRevision: number
): Promise<AgentSummary> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    throw new AgentRevisionConflictError()
  return database.transaction(async (transaction) => {
    await requireProfileManager(transaction, workspaceId, principal)
    const [current] = await transaction
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId)))
      .for('update')
    if (!current) throw new Error('Agent unavailable')
    if (current.lifecycleState === 'active') return summary(current)
    if (current.lifecycleState !== 'draft') throw new AgentNotDraftError()
    if (current.revision !== expectedRevision) throw new AgentRevisionConflictError()
    const [enabled] = await transaction
      .update(agents)
      .set({ lifecycleState: 'active', revision: current.revision + 1, updatedAt: new Date() })
      .where(
        and(
          eq(agents.id, agentId),
          eq(agents.workspaceId, workspaceId),
          eq(agents.lifecycleState, 'draft'),
          eq(agents.revision, expectedRevision)
        )
      )
      .returning()
    if (!enabled) throw new AgentRevisionConflictError()
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.enabled',
      payload: { actorUserId: principal.userId, agentId },
      workspaceId,
    })
    return summary(enabled)
  })
}

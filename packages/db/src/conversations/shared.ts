// Conversation internals shared by channels and messages: row types, and the
// membership, project, agent and group-admission checks both sides enforce.
import type {
  ConversationParticipantRef,
  MessageSenderRef,
  MessageSummary,
  UserPrincipalRef,
} from '@adea-ai/types'
import { and, eq, inArray, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from '../connection'
import { decideGroupTurn, evaluateGroupGrantWindow } from '../group-participation-policy'
import { loadGroupAdmission } from '../group-participation-store'
import {
  agents,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  groupSharingGrants,
  messages,
  projects,
  users,
  workspaceMemberships,
} from '../schema'
import { isWorkspaceMember } from '../workspace-membership'

export type Database = AgentHqDatabase | AgentHqTransaction
export type ChannelRow = typeof channels.$inferSelect
export type MessageRow = typeof messages.$inferSelect
export type MessagePageOptions = Readonly<{
  afterSequence?: number
  authorizationRecordLimit?: number
  /** Read the page immediately before this sequence (exclusive), newest-first, returned ascending. */
  beforeSequence?: number
  limit?: number
  now?: string
  /** Read the newest page (the conversation's tail), returned ascending. */
  tail?: boolean
  threadRootMessageId?: string
}>

export type PortableExportMessagePage = Readonly<{
  bodyByteBudget: number
  bodyJsonBytes: number
  bodyWithinByteBudget: boolean
  bodyWithheldRows: number
  messages: readonly MessageSummary[]
  nextAfterSequence?: number
}>

export type PortableExportMessageProofPage = Readonly<{
  bodyByteBudget: number
  bodyJsonBytes: number
  bodyWithinByteBudget: boolean
  bodyWithheldRows: number
  messages: readonly MessageSummary[]
}>

/**
 * Holds the person a message is written as until it is saved. A guest who signs in to an account
 * hands over what they wrote, and that waits for this message or this message waits for it. Then
 * the guest is gone: the write is told apart as one to ask for again, now as the account. Taken
 * before the channel lock, as the sign-in locks the person before anything of theirs.
 */
export async function holdMessageAuthor(transaction: AgentHqTransaction, userId: string) {
  const [author] = await transaction
    .select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .for('share')
  if (author?.disabledAt)
    // The SQLSTATE PostgreSQL gives a write that lost to a concurrent one.
    throw Object.assign(new Error('Message author signed in to an account'), { code: '40001' })
}

export async function requireMembership(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  if (!(await isWorkspaceMember(database, workspaceId, principal)))
    throw new Error('Channel unavailable')
}

export async function requireActiveProject(
  database: Database,
  workspaceId: string,
  projectId: string
) {
  const [project] = await database
    .select()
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
  return project
}

export async function requireActiveAgent(database: Database, workspaceId: string, agentId: string) {
  const [agent] = await database
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.workspaceId, workspaceId),
        eq(agents.lifecycleState, 'active')
      )
    )
    .limit(1)
  if (!agent) throw new Error('Agent unavailable')
}

/**
 * Agent sender standing for group channels (M15.01 scope reconciliation).
 * The host workspace never vouches for foreign Agents: the sender must be
 * active in its own home workspace AND hold an effective enlistment in this
 * group. Unenlisted or inactive senders fail like a missing channel. The
 * enlistment row is locked, so a concurrent revocation serializes with this
 * check the same way a user's admission does (see requireGroupUserAdmission).
 */
export async function requireGroupAgentSender(
  database: Database,
  workspaceId: string,
  channelId: string,
  agentId: string
) {
  const [agent] = await database
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.lifecycleState, 'active')))
    .limit(1)
  if (!agent) throw new Error('Agent unavailable')
  const admission = await loadGroupAdmission(
    database,
    workspaceId,
    channelId,
    { agentId, kind: 'agent' },
    { forUpdate: true }
  )
  if (
    !admission ||
    evaluateGroupGrantWindow(admission.grant, new Date().toISOString()) !== 'effective'
  )
    throw new Error('Channel unavailable')
}

/**
 * Group senders on the generic boundary clear the same live admission the
 * fenced group post checks (`decideGroupTurn`), so a caller that skips
 * postGroupChannelMessage cannot write as a withheld participant. Runs under
 * the channel row lock the caller already holds (channel before admission, the
 * fence's order) and never calls the group post back, so there is no
 * recursion. A fenced caller has proven user admission at trusted time in this
 * transaction, so it skips only that re-check; membership and Agent standing
 * still apply to it. System senders are not group participants and keep their
 * existing validation: no admission applies to them.
 */
export async function requireGroupSender(
  database: Database,
  workspaceId: string,
  channelId: string,
  sender: MessageSenderRef,
  fenced: boolean
) {
  if (sender.kind === 'agent') {
    await requireGroupAgentSender(database, workspaceId, channelId, sender.agentId)
    return
  }
  if (sender.kind !== 'user') return validateSender(database, workspaceId, sender)
  await requireWorkspaceUser(database, workspaceId, sender.userId)
  if (!fenced) await requireGroupUserAdmission(database, workspaceId, channelId, sender.userId)
}

/**
 * A group user's live admission, decided on trusted time read under the
 * channel lock, with the same rule the fenced group post applies. Used before
 * the writes and again after them, so a lapse during a wait denies.
 */
export async function requireGroupUserAdmission(
  database: Database,
  workspaceId: string,
  channelId: string,
  userId: string
) {
  const admission = await loadGroupAdmission(
    database,
    workspaceId,
    channelId,
    { kind: 'user', userId },
    { forUpdate: true }
  )
  if (
    decideGroupTurn({
      admission,
      groupId: channelId,
      now: new Date().toISOString(),
    }).action !== 'allow'
  )
    throw new Error('Channel unavailable')
}

async function requireWorkspaceUser(database: Database, workspaceId: string, userId: string) {
  const [membership] = await database
    .select({ id: workspaceMemberships.id })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, userId)
      )
    )
    .limit(1)
  if (!membership) throw new Error('Conversation participant unavailable')
}

export async function validateParticipant(
  database: Database,
  workspaceId: string,
  participant: ConversationParticipantRef
) {
  if (participant.kind === 'user')
    await requireWorkspaceUser(database, workspaceId, participant.userId)
  else await requireActiveAgent(database, workspaceId, participant.agentId)
}

/**
 * `validateParticipant` for a whole list in at most two statements, one per kind. The first
 * participant that fails, in list order, names the error, as checking them one by one does.
 */
export async function validateParticipants(
  database: Database,
  workspaceId: string,
  participants: readonly ConversationParticipantRef[]
) {
  if (participants.length < 2) {
    for (const participant of participants)
      await validateParticipant(database, workspaceId, participant)
    return
  }
  // Ids are compared as the database returns them, in lower case.
  const userIds = participants.flatMap((entry) => (entry.kind === 'user' ? [entry.userId] : []))
  const agentIds = participants.flatMap((entry) => (entry.kind === 'agent' ? [entry.agentId] : []))
  const [members, activeAgents] = await Promise.all([
    userIds.length
      ? database
          .select({ id: workspaceMemberships.userId })
          .from(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspaceId),
              inArray(workspaceMemberships.userId, userIds)
            )
          )
      : [],
    agentIds.length
      ? database
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              inArray(agents.id, agentIds),
              eq(agents.workspaceId, workspaceId),
              eq(agents.lifecycleState, 'active')
            )
          )
      : [],
  ])
  const memberIds = new Set(members.map(({ id }) => id))
  const activeAgentIds = new Set(activeAgents.map(({ id }) => id))
  for (const participant of participants)
    if (participant.kind === 'user') {
      if (!memberIds.has(participant.userId.toLowerCase()))
        throw new Error('Conversation participant unavailable')
    } else if (!activeAgentIds.has(participant.agentId.toLowerCase()))
      throw new Error('Agent unavailable')
}

export class ChannelParticipantOverflowError extends Error {
  constructor() {
    super('Channel participants exceed the portable export bound')
    this.name = 'ChannelParticipantOverflowError'
  }
}

export async function validateSender(
  database: Database,
  workspaceId: string,
  sender: MessageSenderRef
) {
  if (sender.kind === 'user') await requireWorkspaceUser(database, workspaceId, sender.userId)
  else if (sender.kind === 'agent') await requireActiveAgent(database, workspaceId, sender.agentId)
  else if (!sender.systemId.trim()) throw new Error('Message sender invalid')
}

/**
 * Refuse a group whose authorization records exceed `limit` per family, before the roster and
 * sharing history are materialized. The records are never truncated: an authorization decision
 * made from part of them could allow what the whole forbids.
 */
export async function assertGroupAuthorizationBound(
  database: Database,
  workspaceId: string,
  channelId: string,
  limit: number
): Promise<void> {
  for (const table of [
    groupAdmissions,
    groupAudienceGrants,
    groupEnlistmentGrants,
    groupSharingGrants,
  ]) {
    const rows = await database
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.channelId, channelId)))
      .limit(limit + 1)
    if (rows.length > limit) throw new ChannelParticipantOverflowError()
  }
}

/**
 * `assertGroupAuthorizationBound` for several groups of one workspace, in four statements however
 * many groups there are. Each group's records are still counted only up to `limit + 1` per family,
 * so a vast group is refused without being read in full, and any group over the bound refuses the
 * whole call with the same error the single check throws.
 */
export async function assertGroupAuthorizationBounds(
  database: Database,
  workspaceId: string,
  channelIds: readonly string[],
  limit: number
): Promise<void> {
  const ids = [...new Set(channelIds)]
  if (!ids.length) return
  const requested = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `
  )
  for (const table of [
    groupAdmissions,
    groupAudienceGrants,
    groupEnlistmentGrants,
    groupSharingGrants,
  ]) {
    const over = (await database.execute(sql`
      select requested.id
      from unnest(array[${requested}]) as requested(id)
      where (
        select count(*) from (
          select 1 from ${table}
          where ${table.workspaceId} = ${workspaceId} and ${table.channelId} = requested.id
          limit ${limit + 1}
        ) as bounded
      ) > ${limit}
      limit 1
    `)) as unknown as readonly unknown[]
    if (over.length > 0) throw new ChannelParticipantOverflowError()
  }
}

/**
 * A group mutation locks the channel before its admission and grant, matching
 * the group write fence so mutation and grant revocation serialize together.
 */
export async function requireGroupMutationStanding(
  database: Database,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef
) {
  await database
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
    .limit(1)
    .for('update')
  await requireGroupTurn(database, workspaceId, { id: channelId, kind: 'group' }, principal)
}

/**
 * Group message writes are turns: editing, deleting or otherwise mutating
 * requires a live participation grant, not just a participant row. Non-group
 * channels skip this entirely; a denied turn answers like a missing channel.
 */
async function requireGroupTurn(
  database: Database,
  workspaceId: string,
  channel: Pick<ChannelRow, 'id' | 'kind'>,
  principal: UserPrincipalRef
) {
  if (channel.kind !== 'group') return
  const admission = await loadGroupAdmission(
    database,
    workspaceId,
    channel.id,
    { kind: 'user', userId: principal.userId },
    { forUpdate: true }
  )
  const decision = decideGroupTurn({
    admission,
    groupId: channel.id,
    now: new Date().toISOString(),
  })
  if (decision.action !== 'allow') throw new Error('Channel unavailable')
}

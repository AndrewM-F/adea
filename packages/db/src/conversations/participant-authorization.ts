// Participant identity and live group-admission standing, shared by roster changes and
// message sends. Keep these checks together so the same authorization and lock order
// apply at both boundaries.
import type { ConversationParticipantRef, MessageSenderRef, UserPrincipalRef } from '@adea-ai/types'
import { and, eq, inArray } from 'drizzle-orm'

import { decideGroupTurn, evaluateGroupGrantWindow } from '../group-participation-policy'
import { loadGroupAdmission } from '../group-participation-store'
import { agents, channels, workspaceMemberships } from '../schema'
import { isWorkspaceMember } from '../workspace-membership'
import type { ChannelRow, Database } from './shared'

export async function requireMembership(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
) {
  if (!(await isWorkspaceMember(database, workspaceId, principal)))
    throw new Error('Channel unavailable')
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

async function validateParticipant(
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

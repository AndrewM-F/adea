import {
  DEVICE_LEAD_PROFILE_PIN,
  externalAgentConversationRef,
  externalAgentGroupConversationRef,
  type AgentSummary,
  type MessageSummary,
  type SealedMessageBody,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { and, desc, eq, inArray, ne, or } from 'drizzle-orm'

import { externalProjectionFor, requireProfileManager, summary } from './agents'
import type { AgentHqDatabase } from './connection'
import { createMessage, getMessageForUser } from './conversations'
import { requireGroupUserAdmission } from './conversations/shared'
import { externalAgentProjection } from './external-agent-projection'
import { decideGroupPublication } from './group-participation-policy'
import { admissionForParticipant, loadGroupRoster } from './group-participation-store'
import {
  agents,
  channels,
  externalAgentBindings,
  externalAgentConnections,
  externalAgentDeliveries,
  externalAgentReplies,
  messages,
  workspaceMemberships,
} from './schema'
import { addressedAgentTurns } from './schema/addressed-agent-turns'
import { appendWorkspaceEvent } from './transactions'
import { lockWorkspaceMembership } from './workspaces'

/**
 * External agents in a signed-in workspace: a workspace agent bound to one of the person's
 * external-agent links (#387). The agent never takes a lead turn here. The desktop that made the
 * link reads the person's messages in the agent's direct chat (it holds the workspace content key),
 * hands them to the provider, and posts each reply back as the agent, sealed under that key, so the
 * server only ever stores sealed bodies. Every call is scoped to the link's owner.
 */

export type ExternalAgentBindingRefusal = 'not_found' | 'already_bound' | 'turn_ended'

/** Refused for a reason the caller answers as itself: a missing link, agent or chat, or a second binding. */
export class ExternalAgentBindingError extends Error {
  readonly code: ExternalAgentBindingRefusal

  constructor(code: ExternalAgentBindingRefusal) {
    super(
      code === 'already_bound'
        ? 'External agent already bound'
        : code === 'turn_ended'
          ? 'External agent turn ended'
          : 'External agent unavailable'
    )
    this.name = 'ExternalAgentBindingError'
    this.code = code
  }
}

/** The idempotency key of a reply's message: one reply id of one link is one message, whatever channel. */
export function externalAgentReplyIdempotencyKey(connectionId: string, replyId: string): string {
  return `external-reply:${connectionId}:${replyId}`
}

/**
 * Makes a workspace agent for one of the person's links. The person must manage the workspace's
 * agents and own the link, which must not be revoked or bound already. The agent is pinned to the
 * device lead profile, like the lead, so nothing hosted is resolved for it.
 */
export async function bindExternalAgent(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef,
  input: Readonly<{ connectionId: string; name: string }>
): Promise<AgentSummary> {
  return database.transaction(async (transaction) => {
    await requireProfileManager(transaction, workspaceId, principal)
    // The link row stays locked through commit, so two binds of one link cannot both pass the
    // check below, and a revoke waits for this bind.
    const [connection] = await transaction
      .select({
        id: externalAgentConnections.id,
        provider: externalAgentConnections.provider,
        state: externalAgentConnections.state,
      })
      .from(externalAgentConnections)
      .where(
        and(
          eq(externalAgentConnections.id, input.connectionId),
          eq(externalAgentConnections.userId, principal.userId),
          ne(externalAgentConnections.state, 'revoked')
        )
      )
      .for('update')
    if (!connection) throw new ExternalAgentBindingError('not_found')
    const [existing] = await transaction
      .select({ agentId: externalAgentBindings.agentId })
      .from(externalAgentBindings)
      .where(eq(externalAgentBindings.connectionId, connection.id))
      .limit(1)
    if (existing) throw new ExternalAgentBindingError('already_bound')
    const [created] = await transaction
      .insert(agents)
      .values({
        workspaceId,
        name: input.name.trim(),
        profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
        profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
        profileState: 'available',
      })
      .returning()
    if (!created) throw new Error('Agent creation failed')
    const [binding] = await transaction
      .insert(externalAgentBindings)
      .values({ agentId: created.id, workspaceId, connectionId: connection.id })
      .onConflictDoNothing({ target: externalAgentBindings.connectionId })
      .returning({ setupDone: externalAgentBindings.setupDone })
    if (!binding) throw new ExternalAgentBindingError('already_bound')
    await appendWorkspaceEvent(transaction, {
      eventType: 'agent.created',
      payload: { actorUserId: principal.userId, agentId: created.id },
      workspaceId,
    })
    return summary(
      created,
      externalAgentProjection({
        provider: connection.provider,
        state: connection.state,
        setupDone: binding.setupDone,
        ownerUserId: principal.userId,
      })
    )
  })
}

/**
 * Records that the person finished the provider's side of the link (its webhook, or its event
 * subscription). Only the link's owner can, and only while the agent is active and the link is not
 * revoked, and only as a member of the workspace. Marking it again changes nothing.
 */
export async function markExternalAgentSetUp(
  database: AgentHqDatabase,
  workspaceId: string,
  agentId: string,
  principal: UserPrincipalRef
): Promise<AgentSummary> {
  return database.transaction(async (transaction) => {
    const [row] = await transaction
      .select({ agent: agents, connectionId: externalAgentBindings.connectionId })
      .from(externalAgentBindings)
      .innerJoin(
        agents,
        and(
          eq(agents.id, externalAgentBindings.agentId),
          eq(agents.workspaceId, externalAgentBindings.workspaceId)
        )
      )
      .innerJoin(
        externalAgentConnections,
        eq(externalAgentConnections.id, externalAgentBindings.connectionId)
      )
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, externalAgentBindings.workspaceId),
          eq(workspaceMemberships.userId, principal.userId)
        )
      )
      .where(
        and(
          eq(externalAgentBindings.agentId, agentId),
          eq(externalAgentBindings.workspaceId, workspaceId),
          eq(agents.lifecycleState, 'active'),
          eq(externalAgentConnections.userId, principal.userId),
          ne(externalAgentConnections.state, 'revoked')
        )
      )
      .limit(1)
    if (!row) throw new ExternalAgentBindingError('not_found')
    await transaction
      .update(externalAgentBindings)
      .set({ setupDone: true })
      .where(eq(externalAgentBindings.agentId, agentId))
    return summary(row.agent, await externalProjectionFor(transaction, agentId))
  })
}

export type ExternalAgentReplyPost = Readonly<{
  message: MessageSummary
  /** False when this reply id was posted before; `message` is then the one written the first time. */
  created: boolean
}>

/**
 * Posts a provider's reply as the agent, sealed by the person's desktop under the workspace content
 * key. The caller must own the agent's unrevoked link, and the channel must be that agent's direct
 * chat, or a group where the reply answers the agent's own live turn (`postGroupReply`). A reply id is posted once: a repeat (a desktop that restarted before
 * acking the relay, which then re-seals the same text with a fresh nonce) answers the message
 * written the first time instead of failing on the changed body.
 */
export async function postExternalAgentReply(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    agentId: string
    replyId: string
    id: string
    bodySealed: SealedMessageBody
    role?: 'assistant' | 'user'
  }>
): Promise<ExternalAgentReplyPost> {
  const [binding] = await database
    .select({
      channelAgentId: channels.agentId,
      channelKind: channels.kind,
      connectionId: externalAgentBindings.connectionId,
    })
    .from(externalAgentBindings)
    .innerJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentBindings.connectionId)
    )
    .innerJoin(
      channels,
      and(
        eq(channels.id, channelId),
        eq(channels.workspaceId, externalAgentBindings.workspaceId),
        inArray(channels.kind, ['direct_agent', 'group'])
      )
    )
    .where(
      and(
        eq(externalAgentBindings.agentId, input.agentId),
        eq(externalAgentBindings.workspaceId, workspaceId),
        eq(externalAgentConnections.userId, principal.userId),
        ne(externalAgentConnections.state, 'revoked')
      )
    )
    .limit(1)
  const inGroup = binding?.channelKind === 'group'
  const role = input.role ?? 'assistant'
  if (!binding || (!inGroup && binding.channelAgentId !== input.agentId))
    throw new ExternalAgentBindingError('not_found')
  if (inGroup && role === 'user') throw new ExternalAgentBindingError('not_found')
  const idempotencyKey = externalAgentReplyIdempotencyKey(binding.connectionId, input.replyId)
  const repeat = () => repeatedReply(database, workspaceId, channelId, principal, idempotencyKey)
  const earlier = await repeat()
  if (earlier) return earlier
  const conversationRef = inGroup
    ? await externalAgentGroupConversationRef(workspaceId, channelId, input.agentId)
    : await externalAgentConversationRef(workspaceId, channelId)
  const [receipt] = await database
    .select({ deliveryKey: externalAgentDeliveries.deliveryKey })
    .from(externalAgentReplies)
    .innerJoin(
      externalAgentDeliveries,
      eq(externalAgentDeliveries.id, externalAgentReplies.deliveryId)
    )
    .where(
      and(
        eq(externalAgentReplies.connectionId, binding.connectionId),
        eq(externalAgentReplies.replyId, input.replyId),
        eq(externalAgentDeliveries.purpose, 'message'),
        inGroup
          ? eq(externalAgentDeliveries.conversationRef, conversationRef)
          : or(
              eq(externalAgentDeliveries.conversationRef, conversationRef),
              eq(externalAgentDeliveries.deliveryKey, 'link:post')
            )
      )
    )
    .limit(1)
  if (!receipt) throw new ExternalAgentBindingError('not_found')
  try {
    const message = inGroup
      ? await postGroupReply(database, workspaceId, channelId, principal, {
          deliveryKey: receipt.deliveryKey,
          reply: {
            id: input.id,
            bodySealed: input.bodySealed,
            idempotencyKey,
            sender: { kind: 'agent' as const, agentId: input.agentId },
          },
        })
      : await createMessage(
          database,
          workspaceId,
          channelId,
          principal,
          role === 'user'
            ? {
                id: input.id,
                bodySealed: input.bodySealed,
                idempotencyKey,
                sender: { kind: 'user' as const, userId: principal.userId },
                externalSessionRef: `external-agent:${binding.connectionId}`,
              }
            : {
                id: input.id,
                bodySealed: input.bodySealed,
                idempotencyKey,
                sender: { kind: 'agent' as const, agentId: input.agentId },
              }
        )
    return { message, created: true }
  } catch (error) {
    // Two posts of one reply raced: the other one wrote it, with its own seal of the same text.
    if (error instanceof Error && error.message === 'Message idempotency conflict') {
      const raced = await repeat()
      if (raced) return raced
    }
    throw error
  }
}

/**
 * A provider's answer to one group message (#388): posted as a reply to that message, and recorded
 * as its turn's one answer, in one transaction. It is refused as `turn_ended` once the turn was
 * cancelled or answered, and once the agent's place in the group is no longer the one the turn was
 * claimed under, so a late answer never outlives the membership that allowed it. A person who left
 * the group is refused as for any group they cannot read.
 */
async function postGroupReply(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  input: Readonly<{
    deliveryKey: string
    reply: Readonly<{
      id: string
      bodySealed: SealedMessageBody
      idempotencyKey: string
      sender: Readonly<{ kind: 'agent'; agentId: string }>
    }>
  }>
): Promise<MessageSummary> {
  const { agentId } = input.reply.sender
  const parts = /^group:([0-9a-f-]{36}):([0-9a-f-]{36})$/.exec(input.deliveryKey)
  if (!parts || parts[2] !== agentId) throw new ExternalAgentBindingError('not_found')
  const triggerMessageId = parts[1]!
  return database.transaction(async (transaction) => {
    // The order every group writer takes: membership, channel, then the claim.
    await lockWorkspaceMembership(transaction, workspaceId, principal.userId, 'authorize')
    await transaction
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.id, channelId), eq(channels.workspaceId, workspaceId)))
      .limit(1)
      .for('update')
    // The message write checks its sender, which is the agent: the person posting is checked here.
    await requireGroupUserAdmission(transaction, workspaceId, channelId, principal.userId)
    const [turn] = await transaction
      .select()
      .from(addressedAgentTurns)
      .where(
        and(
          eq(addressedAgentTurns.workspaceId, workspaceId),
          eq(addressedAgentTurns.channelId, channelId),
          eq(addressedAgentTurns.triggerMessageId, triggerMessageId),
          eq(addressedAgentTurns.agentId, agentId),
          eq(addressedAgentTurns.addresserUserId, principal.userId)
        )
      )
      .orderBy(desc(addressedAgentTurns.dispatchRevision))
      .limit(1)
      .for('update')
    if (!turn) throw new ExternalAgentBindingError('not_found')
    if (turn.state !== 'claimed' && turn.state !== 'dispatching')
      throw new ExternalAgentBindingError('turn_ended')
    const participant = { agentId, kind: 'agent' } as const
    const now = new Date().toISOString()
    const decision = decideGroupPublication({
      admission: admissionForParticipant(
        await loadGroupRoster(transaction, workspaceId, channelId),
        participant
      ),
      job: {
        authorization:
          turn.authGrantId && turn.authRevision
            ? { grantId: turn.authGrantId, groupId: channelId, revision: turn.authRevision }
            : null,
        completedAt: now,
        jobId: turn.id,
        participant,
      },
      now,
      publisher: participant,
    })
    if (decision.action !== 'publish') throw new ExternalAgentBindingError('turn_ended')
    const [trigger] = await transaction
      .select({ deletedAt: messages.deletedAt })
      .from(messages)
      .where(eq(messages.id, triggerMessageId))
      .limit(1)
    const message = await createMessage(transaction, workspaceId, channelId, principal, {
      ...input.reply,
      ...(trigger && !trigger.deletedAt ? { replyToMessageId: triggerMessageId } : {}),
    })
    await transaction
      .update(addressedAgentTurns)
      .set({ responseMessageId: message.id, state: 'responded' })
      .where(eq(addressedAgentTurns.id, turn.id))
    return message
  })
}

async function repeatedReply(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  idempotencyKey: string
): Promise<ExternalAgentReplyPost | undefined> {
  const [existing] = await database
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.channelId, channelId), eq(messages.idempotencyKey, idempotencyKey)))
    .limit(1)
  if (!existing) return undefined
  // The read applies the same visibility as any message read, so a repeat discloses nothing the
  // person could not read already.
  const message = await getMessageForUser(database, workspaceId, existing.id, principal)
  return { message, created: false }
}

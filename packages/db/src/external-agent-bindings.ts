import {
  DEVICE_LEAD_PROFILE_PIN,
  externalAgentConversationRef,
  type AgentSummary,
  type MessageSummary,
  type SealedMessageBody,
  type UserPrincipalRef,
} from '@adea-ai/types'
import { and, eq, ne } from 'drizzle-orm'

import { externalProjectionFor, requireProfileManager, summary } from './agents'
import type { AgentHqDatabase } from './connection'
import { createMessage, getMessageForUser } from './conversations'
import { externalAgentProjection } from './external-agent-projection'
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
import { appendWorkspaceEvent } from './transactions'

/**
 * External agents in a signed-in workspace: a workspace agent bound to one of the person's
 * external-agent links (#387). The agent never takes a lead turn here. The desktop that made the
 * link reads the person's messages in the agent's direct chat (it holds the workspace content key),
 * hands them to the provider, and posts each reply back as the agent, sealed under that key, so the
 * server only ever stores sealed bodies. Every call is scoped to the link's owner.
 */

export type ExternalAgentBindingRefusal = 'not_found' | 'already_bound'

/** Refused for a reason the caller answers as itself: a missing link, agent or chat, or a second binding. */
export class ExternalAgentBindingError extends Error {
  readonly code: ExternalAgentBindingRefusal

  constructor(code: ExternalAgentBindingRefusal) {
    super(code === 'already_bound' ? 'External agent already bound' : 'External agent unavailable')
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
 * Posts a provider's reply as the agent in its direct chat, sealed by the person's desktop under the
 * workspace content key. The caller must own the agent's unrevoked link, and the channel must be
 * that agent's direct chat. A reply id is posted once: a repeat (a desktop that restarted before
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
  }>
): Promise<ExternalAgentReplyPost> {
  const [binding] = await database
    .select({ connectionId: externalAgentBindings.connectionId })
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
        eq(channels.kind, 'direct_agent'),
        eq(channels.agentId, externalAgentBindings.agentId)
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
  if (!binding) throw new ExternalAgentBindingError('not_found')
  const idempotencyKey = externalAgentReplyIdempotencyKey(binding.connectionId, input.replyId)
  const repeat = () => repeatedReply(database, workspaceId, channelId, principal, idempotencyKey)
  const earlier = await repeat()
  if (earlier) return earlier
  const conversationRef = await externalAgentConversationRef(workspaceId, channelId)
  const [receipt] = await database
    .select({ id: externalAgentReplies.id })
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
        eq(externalAgentDeliveries.conversationRef, conversationRef)
      )
    )
    .limit(1)
  if (!receipt) throw new ExternalAgentBindingError('not_found')
  try {
    const message = await createMessage(database, workspaceId, channelId, principal, {
      id: input.id,
      bodySealed: input.bodySealed,
      idempotencyKey,
      sender: { kind: 'agent', agentId: input.agentId },
    })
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

import type { UserPrincipalRef } from '@adea-ai/types'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { externalAgentConnections, externalAgentDeliveries, externalAgentReplies } from './schema'

/**
 * The relay behind external durable agents (#387). Every read and write here is scoped to the
 * person who made the connection, except the two calls the provider's agent makes with its
 * connector token (`externalAgentReplyTarget`, `storeExternalAgentReply`), which are scoped to the
 * token's connection and the claim it hands back. Text never reaches this store readable: replies
 * arrive here already sealed to the person's device.
 */
export type ExternalAgentProvider = 'grok_bot' | 'openai_dot'
export type ExternalAgentConnectionState = 'pending' | 'ready' | 'revoked'
type ExternalAgentDeliveryState = 'queued' | 'sent' | 'failed' | 'answered' | 'cancelled'
export type ExternalAgentDeliveryPurpose = 'message' | 'ping'
export type ExternalAgentSeal = Readonly<{ enc: string; ciphertext: string }>

export type ExternalAgentConnectionRecord = Readonly<{
  id: string
  provider: ExternalAgentProvider
  state: ExternalAgentConnectionState
  label: string
  recipientKey: string
  createdAt: Date
  readyAt: Date | null
  revokedAt: Date | null
}>

export type ExternalAgentDeliveryRecord = Readonly<{
  id: string
  connectionId: string
  deliveryKey: string
  purpose: ExternalAgentDeliveryPurpose
  conversationRef: string
  state: ExternalAgentDeliveryState
  failureCode: string | null
  answerDueAt: Date
  claimExpiresAt: Date
}>

export type ExternalAgentReplyRecord = Readonly<{
  id: string
  deliveryKey: string
  purpose: ExternalAgentDeliveryPurpose
  conversationRef: string
  replyId: string
  sealed: ExternalAgentSeal
  late: boolean
  createdAt: Date
}>

/** At most this many links per person; a revoked one does not count. */
export const EXTERNAL_AGENT_CONNECTIONS_MAX = 32

/** Why a provider's reply was refused, as the agent is told. */
export type ExternalAgentReplyRefusal =
  | 'connection_unknown'
  | 'connection_revoked'
  | 'claim_unknown'
  | 'claim_expired'
  | 'delivery_cancelled'

export class ExternalAgentConnectionLimitError extends Error {
  constructor() {
    super('External agent connection limit reached')
    this.name = 'ExternalAgentConnectionLimitError'
  }
}

export class ExternalAgentDeliveryConflictError extends Error {
  constructor() {
    super('External agent delivery key reused with another claim')
    this.name = 'ExternalAgentDeliveryConflictError'
  }
}

const connectionColumns = {
  id: externalAgentConnections.id,
  provider: externalAgentConnections.provider,
  state: externalAgentConnections.state,
  label: externalAgentConnections.label,
  recipientKey: externalAgentConnections.recipientKey,
  createdAt: externalAgentConnections.createdAt,
  readyAt: externalAgentConnections.readyAt,
  revokedAt: externalAgentConnections.revokedAt,
}

const deliveryColumns = {
  id: externalAgentDeliveries.id,
  connectionId: externalAgentDeliveries.connectionId,
  deliveryKey: externalAgentDeliveries.deliveryKey,
  purpose: externalAgentDeliveries.purpose,
  conversationRef: externalAgentDeliveries.conversationRef,
  state: externalAgentDeliveries.state,
  failureCode: externalAgentDeliveries.failureCode,
  answerDueAt: externalAgentDeliveries.answerDueAt,
  claimExpiresAt: externalAgentDeliveries.claimExpiresAt,
}

/** Links a provider's agent to the person. The connector token is stored only as its digest. */
export async function createExternalAgentConnection(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  input: Readonly<{
    provider: ExternalAgentProvider
    tokenDigest: string
    recipientKey: string
    label: string
  }>
): Promise<ExternalAgentConnectionRecord> {
  return database.transaction(async (transaction) => {
    // One person's links are counted under a lock on their own rows, so two creates cannot both
    // slip under the limit.
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`external-agents:${principal.userId}`}, 0))`
    )
    const [{ count } = { count: 0 }] = await transaction
      .select({ count: sql<number>`count(*)::int` })
      .from(externalAgentConnections)
      .where(
        and(
          eq(externalAgentConnections.userId, principal.userId),
          ne(externalAgentConnections.state, 'revoked')
        )
      )
    if (count >= EXTERNAL_AGENT_CONNECTIONS_MAX) throw new ExternalAgentConnectionLimitError()
    const [row] = await transaction
      .insert(externalAgentConnections)
      .values({ userId: principal.userId, ...input })
      .returning(connectionColumns)
    return row!
  })
}

/** The person's links, oldest first, revoked ones included so the chat can say so. */
export async function listExternalAgentConnections(
  database: AgentHqDatabase,
  principal: UserPrincipalRef
): Promise<ExternalAgentConnectionRecord[]> {
  return database
    .select(connectionColumns)
    .from(externalAgentConnections)
    .where(eq(externalAgentConnections.userId, principal.userId))
    .orderBy(asc(externalAgentConnections.createdAt), asc(externalAgentConnections.id))
}

async function ownedConnection(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string
) {
  const [row] = await database
    .select(connectionColumns)
    .from(externalAgentConnections)
    .where(
      and(
        eq(externalAgentConnections.id, connectionId),
        eq(externalAgentConnections.userId, principal.userId)
      )
    )
    .limit(1)
  return row
}

/**
 * Revokes a link: its token stops working at once, every open delivery is cancelled, and a reply
 * that arrives later is refused. Replies already received stay for the device to take. Undefined
 * when the person has no such link.
 */
export async function revokeExternalAgentConnection(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string
): Promise<ExternalAgentConnectionRecord | undefined> {
  return database.transaction(async (transaction) => {
    const [row] = await transaction
      .update(externalAgentConnections)
      .set({
        state: 'revoked',
        revokedAt: sql`coalesce(${externalAgentConnections.revokedAt}, now())`,
      })
      .where(
        and(
          eq(externalAgentConnections.id, connectionId),
          eq(externalAgentConnections.userId, principal.userId)
        )
      )
      .returning(connectionColumns)
    if (!row) return undefined
    await transaction
      .update(externalAgentDeliveries)
      .set({ state: 'cancelled' })
      .where(
        and(
          eq(externalAgentDeliveries.connectionId, connectionId),
          inArray(externalAgentDeliveries.state, ['queued', 'sent'])
        )
      )
    return row
  })
}

/**
 * Records what the device is about to send, before it sends it. The device keeps the claim it
 * minted; a retry with the same key and claim is the same delivery, and the same key with another
 * claim is refused. Undefined when the person has no such live link.
 */
export async function recordExternalAgentDelivery(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  input: Readonly<{
    deliveryKey: string
    purpose: ExternalAgentDeliveryPurpose
    conversationRef: string
    claimDigest: string
    answerDueAt: Date
    claimExpiresAt: Date
  }>
): Promise<ExternalAgentDeliveryRecord | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection || connection.state === 'revoked') return undefined
  await database
    .insert(externalAgentDeliveries)
    .values({ connectionId, ...input })
    .onConflictDoNothing({
      target: [externalAgentDeliveries.connectionId, externalAgentDeliveries.deliveryKey],
    })
  const [row] = await database
    .select({ ...deliveryColumns, claimDigest: externalAgentDeliveries.claimDigest })
    .from(externalAgentDeliveries)
    .where(
      and(
        eq(externalAgentDeliveries.connectionId, connectionId),
        eq(externalAgentDeliveries.deliveryKey, input.deliveryKey)
      )
    )
    .limit(1)
  if (!row || row.claimDigest !== input.claimDigest) throw new ExternalAgentDeliveryConflictError()
  const { claimDigest: _claimDigest, ...delivery } = row
  return delivery
}

/**
 * Moves a delivery the device dispatched on: the provider took it (`sent`), refused it (`failed`
 * with a code), or the person withdrew it (`cancelled`). An answered delivery stays answered.
 */
export async function settleExternalAgentDelivery(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  deliveryKey: string,
  outcome: Readonly<
    { state: 'sent' } | { state: 'failed'; failureCode: string } | { state: 'cancelled' }
  >
): Promise<ExternalAgentDeliveryRecord | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection) return undefined
  const [row] = await database
    .update(externalAgentDeliveries)
    .set({
      state: outcome.state,
      failureCode: outcome.state === 'failed' ? outcome.failureCode : null,
    })
    .where(
      and(
        eq(externalAgentDeliveries.connectionId, connectionId),
        eq(externalAgentDeliveries.deliveryKey, deliveryKey),
        inArray(externalAgentDeliveries.state, ['queued', 'sent'])
      )
    )
    .returning(deliveryColumns)
  if (row) return row
  const [current] = await database
    .select(deliveryColumns)
    .from(externalAgentDeliveries)
    .where(
      and(
        eq(externalAgentDeliveries.connectionId, connectionId),
        eq(externalAgentDeliveries.deliveryKey, deliveryKey)
      )
    )
    .limit(1)
  return current
}

/** The live link a connector token names, if any: what the MCP endpoint checks at setup. */
export async function externalAgentConnectionForToken(
  database: AgentHqDatabase,
  tokenDigest: string
): Promise<Readonly<{ id: string; state: ExternalAgentConnectionState }> | undefined> {
  const [row] = await database
    .select({ id: externalAgentConnections.id, state: externalAgentConnections.state })
    .from(externalAgentConnections)
    .where(eq(externalAgentConnections.tokenDigest, tokenDigest))
    .limit(1)
  return row
}

export type ExternalAgentReplyTarget = Readonly<{
  connectionId: string
  deliveryId: string
  deliveryKey: string
  purpose: ExternalAgentDeliveryPurpose
  recipientKey: string
  late: boolean
}>

/**
 * Checks a reply the provider's agent sends: its token names a live link, and its claim names a
 * delivery of that link which is neither cancelled nor past its claim. The claim is the only thing
 * that ties a reply to a chat, so a claim from another link, person or chat never matches.
 */
export async function externalAgentReplyTarget(
  database: AgentHqDatabase,
  input: Readonly<{ tokenDigest: string; claimDigest: string; now: Date }>
): Promise<ExternalAgentReplyTarget | { refused: ExternalAgentReplyRefusal }> {
  const [connection] = await database
    .select({
      id: externalAgentConnections.id,
      state: externalAgentConnections.state,
      recipientKey: externalAgentConnections.recipientKey,
    })
    .from(externalAgentConnections)
    .where(eq(externalAgentConnections.tokenDigest, input.tokenDigest))
    .limit(1)
  if (!connection) return { refused: 'connection_unknown' }
  if (connection.state === 'revoked') return { refused: 'connection_revoked' }
  const [delivery] = await database
    .select(deliveryColumns)
    .from(externalAgentDeliveries)
    .where(
      and(
        eq(externalAgentDeliveries.claimDigest, input.claimDigest),
        eq(externalAgentDeliveries.connectionId, connection.id)
      )
    )
    .limit(1)
  if (!delivery) return { refused: 'claim_unknown' }
  if (delivery.state === 'cancelled') return { refused: 'delivery_cancelled' }
  if (delivery.claimExpiresAt.getTime() <= input.now.getTime()) return { refused: 'claim_expired' }
  return {
    connectionId: connection.id,
    deliveryId: delivery.id,
    deliveryKey: delivery.deliveryKey,
    purpose: delivery.purpose,
    recipientKey: connection.recipientKey,
    late: delivery.answerDueAt.getTime() < input.now.getTime(),
  }
}

/**
 * Keeps one sealed reply for the device. A repeat of the agent's reply id is the same reply and
 * stores nothing. The delivery reads answered, and an answered ping makes the link ready: a link
 * is ready only after a real round trip.
 */
export async function storeExternalAgentReply(
  database: AgentHqDatabase,
  target: ExternalAgentReplyTarget,
  input: Readonly<{ replyId: string; sealed: ExternalAgentSeal }>
): Promise<'stored' | 'duplicate'> {
  return database.transaction(async (transaction) => {
    const inserted = await transaction
      .insert(externalAgentReplies)
      .values({
        connectionId: target.connectionId,
        deliveryId: target.deliveryId,
        replyId: input.replyId,
        sealed: input.sealed,
        late: target.late,
      })
      .onConflictDoNothing({
        target: [externalAgentReplies.connectionId, externalAgentReplies.replyId],
      })
      .returning({ id: externalAgentReplies.id })
    if (inserted.length === 0) return 'duplicate'
    await transaction
      .update(externalAgentDeliveries)
      .set({ state: 'answered', failureCode: null })
      .where(
        and(
          eq(externalAgentDeliveries.id, target.deliveryId),
          ne(externalAgentDeliveries.state, 'cancelled')
        )
      )
    if (target.purpose === 'ping')
      await transaction
        .update(externalAgentConnections)
        .set({ state: 'ready', readyAt: sql`coalesce(${externalAgentConnections.readyAt}, now())` })
        .where(
          and(
            eq(externalAgentConnections.id, target.connectionId),
            eq(externalAgentConnections.state, 'pending')
          )
        )
    return 'stored'
  })
}

/** Replies waiting for the person's device on one link, oldest first. */
export async function listExternalAgentReplies(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  limit = 50
): Promise<ExternalAgentReplyRecord[] | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection) return undefined
  return database
    .select({
      id: externalAgentReplies.id,
      deliveryKey: externalAgentDeliveries.deliveryKey,
      purpose: externalAgentDeliveries.purpose,
      conversationRef: externalAgentDeliveries.conversationRef,
      replyId: externalAgentReplies.replyId,
      sealed: externalAgentReplies.sealed,
      late: externalAgentReplies.late,
      createdAt: externalAgentReplies.createdAt,
    })
    .from(externalAgentReplies)
    .innerJoin(
      externalAgentDeliveries,
      eq(externalAgentDeliveries.id, externalAgentReplies.deliveryId)
    )
    .where(eq(externalAgentReplies.connectionId, connectionId))
    .orderBy(asc(externalAgentReplies.createdAt), asc(externalAgentReplies.id))
    .limit(Math.min(Math.max(Math.trunc(limit), 1), 100))
}

/** The device has the replies in its chat: they are deleted here. Returns how many went. */
export async function acknowledgeExternalAgentReplies(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  replyIds: readonly string[]
): Promise<number | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection) return undefined
  if (replyIds.length === 0) return 0
  const deleted = await database
    .delete(externalAgentReplies)
    .where(
      and(
        eq(externalAgentReplies.connectionId, connectionId),
        inArray(externalAgentReplies.id, [...replyIds])
      )
    )
    .returning({ id: externalAgentReplies.id })
  return deleted.length
}

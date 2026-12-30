import type { UserPrincipalRef } from '@adea-ai/types'
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { unionAll } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import {
  externalAgentConnections,
  externalAgentDeliveries,
  externalAgentOAuthClients,
  externalAgentOAuthGrants,
  externalAgentReplies,
  externalAgentSubscriptions,
  externalAgentSharedFiles,
} from './schema'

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

/** At most this many live subscriptions per link; an expired one does not count. */
const EXTERNAL_AGENT_SUBSCRIPTIONS_MAX = 100

/** At most this many replies per delivery, counted by the agent's own reply ids. */
const EXTERNAL_AGENT_REPLIES_PER_DELIVERY_MAX = 50

/** Why a provider's reply was refused, as the agent is told. */
export type ExternalAgentReplyRefusal =
  | 'connection_unknown'
  | 'connection_revoked'
  | 'claim_unknown'
  | 'claim_expired'
  | 'delivery_cancelled'
  | 'reply_id_conflict'
  | 'reply_limit'

export class ExternalAgentConnectionLimitError extends Error {
  constructor() {
    super('External agent connection limit reached')
    this.name = 'ExternalAgentConnectionLimitError'
  }
}

export class ExternalAgentSubscriptionLimitError extends Error {
  constructor() {
    super('External agent subscription limit reached')
    this.name = 'ExternalAgentSubscriptionLimitError'
  }
}

export class ExternalAgentDeliveryConflictError extends Error {
  constructor() {
    super('External agent delivery key reused with different admission details')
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
    // The same request sent again carries the same token: it is answered with the link it made.
    const [made] = await transaction
      .select(connectionColumns)
      .from(externalAgentConnections)
      .where(
        and(
          eq(externalAgentConnections.tokenDigest, input.tokenDigest),
          eq(externalAgentConnections.userId, principal.userId)
        )
      )
    if (made) return made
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
  database: AgentHqDatabase | AgentHqTransaction,
  principal: UserPrincipalRef,
  connectionId: string,
  lock = false
) {
  const query = database
    .select(connectionColumns)
    .from(externalAgentConnections)
    .where(
      and(
        eq(externalAgentConnections.id, connectionId),
        eq(externalAgentConnections.userId, principal.userId)
      )
    )
    .limit(1)
  const [row] = await (lock ? query.for('update') : query)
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
    const [row] = await revokeConnections(
      transaction,
      and(
        eq(externalAgentConnections.id, connectionId),
        eq(externalAgentConnections.userId, principal.userId)
      )
    )
    return row
  })
}

/**
 * Gives a link a new connector token: the old one stops working at once and everyone signed in with
 * it is signed out, so the link waits for its agent again. Its chat, its deliveries and what the
 * device seals with stay. Undefined when the person has no such link, or revoked it.
 */
export async function renewExternalAgentConnectionToken(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  tokenDigest: string
): Promise<ExternalAgentConnectionRecord | undefined> {
  return database.transaction(async (transaction) => {
    const [row] = await transaction
      .update(externalAgentConnections)
      .set({ tokenDigest, state: 'pending', readyAt: null })
      .where(
        and(
          eq(externalAgentConnections.id, connectionId),
          eq(externalAgentConnections.userId, principal.userId),
          ne(externalAgentConnections.state, 'revoked')
        )
      )
      .returning(connectionColumns)
    if (row)
      await transaction
        .delete(externalAgentOAuthGrants)
        .where(eq(externalAgentOAuthGrants.connectionId, connectionId))
    return row
  })
}

/** Revokes every link one person still has, inside the caller's transaction (account deletion). */
export async function revokeOwnerExternalAgentConnections(
  transaction: AgentHqTransaction,
  userId: string
): Promise<void> {
  await revokeConnections(
    transaction,
    and(eq(externalAgentConnections.userId, userId), ne(externalAgentConnections.state, 'revoked'))
  )
}

async function revokeConnections(transaction: AgentHqTransaction, which: SQL | undefined) {
  const rows = await transaction
    .update(externalAgentConnections)
    .set({
      state: 'revoked',
      revokedAt: sql`coalesce(${externalAgentConnections.revokedAt}, now())`,
    })
    .where(which)
    .returning(connectionColumns)
  if (rows.length === 0) return rows
  const connectionIds = rows.map((row) => row.id)
  await transaction
    .delete(externalAgentOAuthGrants)
    .where(inArray(externalAgentOAuthGrants.connectionId, connectionIds))
  await transaction
    .delete(externalAgentSubscriptions)
    .where(inArray(externalAgentSubscriptions.connectionId, connectionIds))
  await transaction
    .update(externalAgentDeliveries)
    .set({ state: 'cancelled' })
    .where(
      and(
        inArray(externalAgentDeliveries.connectionId, connectionIds),
        inArray(externalAgentDeliveries.state, ['queued', 'sent'])
      )
    )
  return rows
}

/**
 * Records what the device is about to send, before it sends it. The device keeps the claim it
 * minted; a retry with the same claim, purpose and conversation is the same delivery. Reusing
 * the key with different admission details is refused. Undefined when the person has no live link.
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
  // Admission and revocation serialize on the connection row. If revoked first, the
  // device cannot mint a claim that escapes the cancellation transaction.
  return database.transaction(async (transaction) => {
    const connection = await ownedConnection(transaction, principal, connectionId, true)
    if (!connection || connection.state === 'revoked') return undefined
    await transaction
      .insert(externalAgentDeliveries)
      .values({ connectionId, ...input })
      .onConflictDoNothing({
        target: [externalAgentDeliveries.connectionId, externalAgentDeliveries.deliveryKey],
      })
    const [row] = await transaction
      .select({ ...deliveryColumns, claimDigest: externalAgentDeliveries.claimDigest })
      .from(externalAgentDeliveries)
      .where(
        and(
          eq(externalAgentDeliveries.connectionId, connectionId),
          eq(externalAgentDeliveries.deliveryKey, input.deliveryKey)
        )
      )
      .limit(1)
    if (
      !row ||
      row.claimDigest !== input.claimDigest ||
      row.conversationRef !== input.conversationRef ||
      row.purpose !== input.purpose
    )
      throw new ExternalAgentDeliveryConflictError()
    if (row.state === 'failed') {
      const [reopened] = await transaction
        .update(externalAgentDeliveries)
        .set({
          state: 'queued',
          failureCode: null,
          answerDueAt: input.answerDueAt,
          claimExpiresAt: input.claimExpiresAt,
        })
        .where(
          and(
            eq(externalAgentDeliveries.connectionId, connectionId),
            eq(externalAgentDeliveries.deliveryKey, input.deliveryKey)
          )
        )
        .returning(deliveryColumns)
      if (reopened) return reopened
    }
    const { claimDigest: _claimDigest, ...delivery } = row
    return delivery
  })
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
  input: Readonly<
    ({ tokenDigest: string } | { connectionId: string }) & { claimDigest: string; now: Date }
  >
): Promise<ExternalAgentReplyTarget | { refused: ExternalAgentReplyRefusal }> {
  // One lookup checks the link and its delivery together. The connection is read once even when
  // the caller already resolved the link for the bearer, and a missing connection still wins over
  // a missing claim in the refusal order below.
  const [row] = await database
    .select({
      answerDueAt: externalAgentDeliveries.answerDueAt,
      claimExpiresAt: externalAgentDeliveries.claimExpiresAt,
      connectionId: externalAgentConnections.id,
      connectionState: externalAgentConnections.state,
      deliveryId: externalAgentDeliveries.id,
      deliveryKey: externalAgentDeliveries.deliveryKey,
      deliveryState: externalAgentDeliveries.state,
      purpose: externalAgentDeliveries.purpose,
      recipientKey: externalAgentConnections.recipientKey,
    })
    .from(externalAgentConnections)
    .leftJoin(
      externalAgentDeliveries,
      and(
        eq(externalAgentDeliveries.claimDigest, input.claimDigest),
        eq(externalAgentDeliveries.connectionId, externalAgentConnections.id)
      )
    )
    .where(
      'tokenDigest' in input
        ? eq(externalAgentConnections.tokenDigest, input.tokenDigest)
        : eq(externalAgentConnections.id, input.connectionId)
    )
    .limit(1)
  if (!row) return { refused: 'connection_unknown' }
  if (row.connectionState === 'revoked') return { refused: 'connection_revoked' }
  if (!row.deliveryId) return { refused: 'claim_unknown' }
  if (row.deliveryState === 'cancelled') return { refused: 'delivery_cancelled' }
  if (row.claimExpiresAt!.getTime() <= input.now.getTime()) return { refused: 'claim_expired' }
  return {
    connectionId: row.connectionId,
    deliveryId: row.deliveryId,
    deliveryKey: row.deliveryKey!,
    purpose: row.purpose!,
    recipientKey: row.recipientKey,
    late: row.answerDueAt!.getTime() < input.now.getTime(),
  }
}

/**
 * Keeps one sealed reply for the device. A repeat of the agent's reply id is the same reply and
 * stores nothing; a new id past EXTERNAL_AGENT_REPLIES_PER_DELIVERY_MAX is refused. The delivery
 * reads answered, and an answered ping makes the link ready: a link is ready only after a real
 * round trip.
 */
export async function storeExternalAgentReply(
  database: AgentHqDatabase,
  target: ExternalAgentReplyTarget,
  input: Readonly<{ replyId: string; sealed: ExternalAgentSeal }>
): Promise<'stored' | 'duplicate' | { refused: ExternalAgentReplyRefusal }> {
  return database.transaction(async (transaction) => {
    // The claim was checked before the reply was sealed. Recheck under the same locks as
    // revocation/cancellation before persisting anything, including an already-issued target.
    const [connection] = await transaction
      .select({ state: externalAgentConnections.state })
      .from(externalAgentConnections)
      .where(eq(externalAgentConnections.id, target.connectionId))
      .for('update')
    if (!connection) return { refused: 'connection_unknown' }
    if (connection.state === 'revoked') return { refused: 'connection_revoked' }
    const [delivery] = await transaction
      .select(deliveryColumns)
      .from(externalAgentDeliveries)
      .where(
        and(
          eq(externalAgentDeliveries.id, target.deliveryId),
          eq(externalAgentDeliveries.connectionId, target.connectionId)
        )
      )
      .for('update')
    if (!delivery) return { refused: 'claim_unknown' }
    if (delivery.state === 'cancelled') return { refused: 'delivery_cancelled' }
    if (delivery.claimExpiresAt.getTime() <= Date.now()) return { refused: 'claim_expired' }
    // The connection's lock holds every other reply of this link until this one is in.
    const [existing] = await transaction
      .select({ deliveryId: externalAgentReplies.deliveryId })
      .from(externalAgentReplies)
      .where(
        and(
          eq(externalAgentReplies.connectionId, target.connectionId),
          eq(externalAgentReplies.replyId, input.replyId)
        )
      )
    if (existing)
      return existing.deliveryId === target.deliveryId
        ? 'duplicate'
        : { refused: 'reply_id_conflict' }
    const taken = await transaction.$count(
      externalAgentReplies,
      and(
        eq(externalAgentReplies.connectionId, target.connectionId),
        eq(externalAgentReplies.deliveryId, target.deliveryId)
      )
    )
    if (taken >= EXTERNAL_AGENT_REPLIES_PER_DELIVERY_MAX) return { refused: 'reply_limit' }
    await transaction.insert(externalAgentReplies).values({
      connectionId: target.connectionId,
      deliveryId: target.deliveryId,
      replyId: input.replyId,
      sealed: input.sealed,
      late: target.late,
    })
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

/** Maximum unacknowledged link-level posts (`post` tool) held while the desktop is offline. */
const EXTERNAL_AGENT_POSTS_UNACKED_MAX = 200
/** Sentinel delivery key and conversation ref for link-level posts (matches @adea-ai/api-client). */
const EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY = 'link:post'
const EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF = `conv_${'0'.repeat(64)}`

/** Looks up a non-revoked connection owned by `principal`, for push WebSocket auth. */
export async function ownedExternalAgentConnection(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string
): Promise<ExternalAgentConnectionRecord | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection || connection.state === 'revoked') return undefined
  return connection
}

/**
 * Stores one link-level post (`post` MCP tool) sealed to the link's device key. Uses a single
 * sentinel delivery row per connection (`link:post`) so no schema migration is required and
 * existing reply listing, idempotency, and acknowledgement paths work unchanged.
 */
export async function storeExternalAgentPost(
  database: AgentHqDatabase,
  input: Readonly<{
    connectionId: string
    replyId: string
    sealed: ExternalAgentSeal
    claimDigest: string
  }>
): Promise<'stored' | 'duplicate' | { refused: ExternalAgentReplyRefusal }> {
  return database.transaction(async (transaction) => {
    const [connection] = await transaction
      .select({ state: externalAgentConnections.state })
      .from(externalAgentConnections)
      .where(eq(externalAgentConnections.id, input.connectionId))
      .for('update')
    if (!connection) return { refused: 'connection_unknown' }
    if (connection.state === 'revoked') return { refused: 'connection_revoked' }
    await transaction
      .insert(externalAgentDeliveries)
      .values({
        connectionId: input.connectionId,
        deliveryKey: EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY,
        purpose: 'message',
        conversationRef: EXTERNAL_AGENT_LINK_POST_CONVERSATION_REF,
        claimDigest: input.claimDigest,
        state: 'answered',
        answerDueAt: new Date(0),
        claimExpiresAt: new Date(0),
      })
      .onConflictDoNothing()
    const [delivery] = await transaction
      .select({ id: externalAgentDeliveries.id })
      .from(externalAgentDeliveries)
      .where(
        and(
          eq(externalAgentDeliveries.connectionId, input.connectionId),
          eq(externalAgentDeliveries.deliveryKey, EXTERNAL_AGENT_LINK_POST_DELIVERY_KEY)
        )
      )
      .limit(1)
    if (!delivery) return { refused: 'connection_unknown' }
    const [existing] = await transaction
      .select({ deliveryId: externalAgentReplies.deliveryId })
      .from(externalAgentReplies)
      .where(
        and(
          eq(externalAgentReplies.connectionId, input.connectionId),
          eq(externalAgentReplies.replyId, input.replyId)
        )
      )
    if (existing)
      return existing.deliveryId === delivery.id ? 'duplicate' : { refused: 'reply_id_conflict' }
    const unacked = await transaction.$count(
      externalAgentReplies,
      and(
        eq(externalAgentReplies.connectionId, input.connectionId),
        eq(externalAgentReplies.deliveryId, delivery.id),
        isNotNull(externalAgentReplies.sealed)
      )
    )
    if (unacked >= EXTERNAL_AGENT_POSTS_UNACKED_MAX) return { refused: 'reply_limit' }
    await transaction.insert(externalAgentReplies).values({
      connectionId: input.connectionId,
      deliveryId: delivery.id,
      replyId: input.replyId,
      sealed: input.sealed,
      late: false,
    })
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
  const rows = await database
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
    .where(
      and(
        eq(externalAgentReplies.connectionId, connectionId),
        isNotNull(externalAgentReplies.sealed)
      )
    )
    .orderBy(asc(externalAgentReplies.createdAt), asc(externalAgentReplies.id))
    .limit(Math.min(Math.max(Math.trunc(limit), 1), 100))
  return rows.flatMap((row) => (row.sealed ? [{ ...row, sealed: row.sealed }] : []))
}

/** Erases acknowledged ciphertext while keeping the reply id bound to its original delivery. */
export async function acknowledgeExternalAgentReplies(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  replyIds: readonly string[]
): Promise<number | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection) return undefined
  if (replyIds.length === 0) return 0
  const acknowledged = await database
    .update(externalAgentReplies)
    .set({ sealed: null })
    .where(
      and(
        eq(externalAgentReplies.connectionId, connectionId),
        inArray(externalAgentReplies.id, [...replyIds]),
        isNotNull(externalAgentReplies.sealed)
      )
    )
    .returning({ id: externalAgentReplies.id })
  return acknowledged.length
}

export type ExternalAgentReceiptState = 'waiting' | 'delivered' | 'unknown'

/**
 * Whether the desktop has taken each of the agent's replies or posts on one link. A reply whose
 * seal was cleared was acknowledged by the desktop. Scoped to the link the bearer named.
 */
export async function externalAgentReceipts(
  database: AgentHqDatabase,
  connectionId: string,
  replyIds: readonly string[]
): Promise<ReadonlyArray<Readonly<{ id: string; state: ExternalAgentReceiptState }>>> {
  if (replyIds.length === 0) return []
  const rows = await database
    .select({ replyId: externalAgentReplies.replyId, sealed: externalAgentReplies.sealed })
    .from(externalAgentReplies)
    .where(
      and(
        eq(externalAgentReplies.connectionId, connectionId),
        inArray(externalAgentReplies.replyId, [...replyIds])
      )
    )
  const found = new Map(
    rows.map((row) => [row.replyId, row.sealed ? 'waiting' : 'delivered'] as const)
  )
  return replyIds.map((id) => ({ id, state: found.get(id) ?? 'unknown' }))
}

export const EXTERNAL_AGENT_SHARED_FILE_MAX_BYTES = 25 * 1024 * 1024
const EXTERNAL_AGENT_SHARED_FILE_TTL_MS = 15 * 60 * 1000
const EXTERNAL_AGENT_SHARED_FILES_PER_CONNECTION_MAX = 40

export async function storeExternalAgentSharedFile(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  input: Readonly<{
    tokenDigest: string
    name: string
    mimeType: string
    sizeBytes: number
    content: string
    now: Date
  }>
): Promise<Readonly<{ expiresAt: Date }> | undefined | 'limit'> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection || connection.state === 'revoked') return undefined
  const live = await database.$count(
    externalAgentSharedFiles,
    and(
      eq(externalAgentSharedFiles.connectionId, connectionId),
      gt(externalAgentSharedFiles.expiresAt, input.now)
    )
  )
  if (live >= EXTERNAL_AGENT_SHARED_FILES_PER_CONNECTION_MAX) return 'limit'
  const expiresAt = new Date(input.now.getTime() + EXTERNAL_AGENT_SHARED_FILE_TTL_MS)
  await database.insert(externalAgentSharedFiles).values({
    connectionId,
    tokenDigest: input.tokenDigest,
    name: input.name,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    content: input.content,
    expiresAt,
  })
  return { expiresAt }
}

/** A live shared file by its token digest, only while its link is not revoked. */
export async function readExternalAgentSharedFile(
  database: AgentHqDatabase,
  tokenDigest: string,
  now: Date
): Promise<Readonly<{ name: string; mimeType: string; content: string }> | undefined> {
  const [row] = await database
    .select({
      name: externalAgentSharedFiles.name,
      mimeType: externalAgentSharedFiles.mimeType,
      content: externalAgentSharedFiles.content,
      expiresAt: externalAgentSharedFiles.expiresAt,
      state: externalAgentConnections.state,
    })
    .from(externalAgentSharedFiles)
    .innerJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentSharedFiles.connectionId)
    )
    .where(eq(externalAgentSharedFiles.tokenDigest, tokenDigest))
    .limit(1)
  if (!row || row.state === 'revoked' || row.expiresAt.getTime() <= now.getTime()) return undefined
  return { name: row.name, mimeType: row.mimeType, content: row.content }
}

/** Deletes shared files past their expiry. */
export async function sweepExternalAgentSharedFiles(
  database: AgentHqDatabase,
  now: Date
): Promise<number> {
  const removed = await database
    .delete(externalAgentSharedFiles)
    .where(lt(externalAgentSharedFiles.expiresAt, now))
    .returning({ id: externalAgentSharedFiles.id })
  return removed.length
}

// ---- OAuth for provider connectors, and OpenAI dots' MCP Events subscriptions -------------

/** The link a bearer names: its connector token, or a live OAuth access token issued for it. */
export type ExternalAgentBearerLink = Readonly<{
  id: string
  provider: ExternalAgentProvider
  state: ExternalAgentConnectionState
  recipientKey: string
}>

const bearerColumns = {
  id: externalAgentConnections.id,
  provider: externalAgentConnections.provider,
  state: externalAgentConnections.state,
  recipientKey: externalAgentConnections.recipientKey,
}

/**
 * Resolves what a provider presents to Adea's MCP server: the link's own connector token (Grok's
 * static header), or an access token the OAuth flow issued for the link that has not expired.
 */
export async function externalAgentLinkForBearer(
  database: AgentHqDatabase,
  digest: string,
  now: Date
): Promise<ExternalAgentBearerLink | undefined> {
  // Direct connector tokens win over OAuth access tokens for the same digest, as they did when
  // the direct lookup was tried first; both indexed lookups now go out as one statement.
  const direct = database
    .select({
      ...bearerColumns,
      rank: sql<number>`0`.as('bearer_rank'),
    })
    .from(externalAgentConnections)
    .where(eq(externalAgentConnections.tokenDigest, digest))
  const granted = database
    .select({
      ...bearerColumns,
      rank: sql<number>`1`.as('bearer_rank'),
    })
    .from(externalAgentOAuthGrants)
    .innerJoin(
      externalAgentConnections,
      eq(externalAgentConnections.id, externalAgentOAuthGrants.connectionId)
    )
    .where(
      and(
        eq(externalAgentOAuthGrants.tokenDigest, digest),
        eq(externalAgentOAuthGrants.kind, 'access'),
        gt(externalAgentOAuthGrants.expiresAt, now)
      )
    )
  const candidates = unionAll(direct, granted).as('bearer_candidates')
  const [found] = await database
    .select({
      id: candidates.id,
      provider: candidates.provider,
      state: candidates.state,
      recipientKey: candidates.recipientKey,
    })
    .from(candidates)
    .orderBy(asc(candidates.rank))
    .limit(1)
  return found
}

export type ExternalAgentOAuthClientRecord = Readonly<{
  clientId: string
  clientName: string
  redirectUris: string[]
}>

/** Registers a public OAuth client; registering the same redirect URIs again is the same client. */
export async function registerExternalAgentOAuthClient(
  database: AgentHqDatabase,
  input: ExternalAgentOAuthClientRecord
): Promise<ExternalAgentOAuthClientRecord> {
  await database.insert(externalAgentOAuthClients).values(input).onConflictDoNothing()
  const [row] = await database
    .select({
      clientId: externalAgentOAuthClients.clientId,
      clientName: externalAgentOAuthClients.clientName,
      redirectUris: externalAgentOAuthClients.redirectUris,
    })
    .from(externalAgentOAuthClients)
    .where(eq(externalAgentOAuthClients.clientId, input.clientId))
    .limit(1)
  return row!
}

export async function externalAgentOAuthClient(
  database: AgentHqDatabase,
  clientId: string
): Promise<ExternalAgentOAuthClientRecord | undefined> {
  const [row] = await database
    .select({
      clientId: externalAgentOAuthClients.clientId,
      clientName: externalAgentOAuthClients.clientName,
      redirectUris: externalAgentOAuthClients.redirectUris,
    })
    .from(externalAgentOAuthClients)
    .where(eq(externalAgentOAuthClients.clientId, clientId))
    .limit(1)
  return row
}

/**
 * Issues a one-time authorization code for the link the person's connector token names. Undefined
 * when the token names no live link.
 */
export async function issueExternalAgentAuthorizationCode(
  database: AgentHqDatabase,
  input: Readonly<{
    connectionTokenDigest: string
    clientId: string
    codeDigest: string
    redirectUri: string
    codeChallenge: string
    expiresAt: Date
  }>
): Promise<Readonly<{ connectionId: string; label: string }> | undefined> {
  const [connection] = await database
    .select({
      id: externalAgentConnections.id,
      state: externalAgentConnections.state,
      label: externalAgentConnections.label,
    })
    .from(externalAgentConnections)
    .where(eq(externalAgentConnections.tokenDigest, input.connectionTokenDigest))
    .limit(1)
  if (!connection || connection.state === 'revoked') return undefined
  await database.insert(externalAgentOAuthGrants).values({
    connectionId: connection.id,
    clientId: input.clientId,
    kind: 'code',
    tokenDigest: input.codeDigest,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    expiresAt: input.expiresAt,
  })
  return { connectionId: connection.id, label: connection.label }
}

/**
 * Spends an authorization code, once: the caller checks PKCE against the returned challenge. A
 * code for another client, a used or expired code, or one whose link was revoked is undefined.
 */
export async function redeemExternalAgentAuthorizationCode(
  database: AgentHqDatabase,
  input: Readonly<{ codeDigest: string; clientId: string; now: Date }>
): Promise<
  Readonly<{ connectionId: string; redirectUri: string; codeChallenge: string }> | undefined
> {
  const [row] = await database
    .update(externalAgentOAuthGrants)
    .set({ usedAt: input.now })
    .where(
      and(
        eq(externalAgentOAuthGrants.tokenDigest, input.codeDigest),
        eq(externalAgentOAuthGrants.kind, 'code'),
        eq(externalAgentOAuthGrants.clientId, input.clientId),
        isNull(externalAgentOAuthGrants.usedAt),
        gt(externalAgentOAuthGrants.expiresAt, input.now)
      )
    )
    .returning({
      connectionId: externalAgentOAuthGrants.connectionId,
      redirectUri: externalAgentOAuthGrants.redirectUri,
      codeChallenge: externalAgentOAuthGrants.codeChallenge,
    })
  if (!row?.redirectUri || !row.codeChallenge) return undefined
  const [connection] = await database
    .select({ state: externalAgentConnections.state })
    .from(externalAgentConnections)
    .where(eq(externalAgentConnections.id, row.connectionId))
    .limit(1)
  if (!connection || connection.state === 'revoked') return undefined
  return {
    connectionId: row.connectionId,
    redirectUri: row.redirectUri,
    codeChallenge: row.codeChallenge,
  }
}

export type ExternalAgentIssuedTokens = Readonly<{
  accessDigest: string
  accessExpiresAt: Date
  refreshDigest: string
  refreshExpiresAt: Date
}>

/** Stores an access and refresh token pair for a link, by their digests. */
export async function issueExternalAgentOAuthTokens(
  database: AgentHqDatabase,
  input: Readonly<{ connectionId: string; clientId: string }> & ExternalAgentIssuedTokens
): Promise<void> {
  await database.insert(externalAgentOAuthGrants).values([
    {
      connectionId: input.connectionId,
      clientId: input.clientId,
      kind: 'access',
      tokenDigest: input.accessDigest,
      expiresAt: input.accessExpiresAt,
    },
    {
      connectionId: input.connectionId,
      clientId: input.clientId,
      kind: 'refresh',
      tokenDigest: input.refreshDigest,
      expiresAt: input.refreshExpiresAt,
    },
  ])
}

/**
 * Trades a refresh token for a new pair; the old refresh token is gone either way. Undefined when
 * it is unknown, expired, another client's, or its link was revoked.
 */
export async function rotateExternalAgentRefreshToken(
  database: AgentHqDatabase,
  input: Readonly<{ refreshDigest: string; clientId: string; now: Date }> &
    Readonly<{ next: ExternalAgentIssuedTokens }>
): Promise<Readonly<{ connectionId: string }> | undefined> {
  return database.transaction(async (transaction) => {
    const [spent] = await transaction
      .delete(externalAgentOAuthGrants)
      .where(
        and(
          eq(externalAgentOAuthGrants.tokenDigest, input.refreshDigest),
          eq(externalAgentOAuthGrants.kind, 'refresh')
        )
      )
      .returning({
        connectionId: externalAgentOAuthGrants.connectionId,
        clientId: externalAgentOAuthGrants.clientId,
        expiresAt: externalAgentOAuthGrants.expiresAt,
      })
    if (!spent || spent.clientId !== input.clientId) return undefined
    if (spent.expiresAt.getTime() <= input.now.getTime()) return undefined
    const [connection] = await transaction
      .select({ state: externalAgentConnections.state })
      .from(externalAgentConnections)
      .where(eq(externalAgentConnections.id, spent.connectionId))
      .limit(1)
    if (!connection || connection.state === 'revoked') return undefined
    // Spent codes and expired tokens of this link go with the rotation.
    await transaction
      .delete(externalAgentOAuthGrants)
      .where(
        and(
          eq(externalAgentOAuthGrants.connectionId, spent.connectionId),
          or(
            lte(externalAgentOAuthGrants.expiresAt, input.now),
            isNotNull(externalAgentOAuthGrants.usedAt)
          )
        )
      )
    await transaction.insert(externalAgentOAuthGrants).values([
      {
        connectionId: spent.connectionId,
        clientId: input.clientId,
        kind: 'access',
        tokenDigest: input.next.accessDigest,
        expiresAt: input.next.accessExpiresAt,
      },
      {
        connectionId: spent.connectionId,
        clientId: input.clientId,
        kind: 'refresh',
        tokenDigest: input.next.refreshDigest,
        expiresAt: input.next.refreshExpiresAt,
      },
    ])
    return { connectionId: spent.connectionId }
  })
}

export type ExternalAgentSubscriptionRecord = Readonly<{
  id: string
  eventName: string
  sealed: ExternalAgentSeal
  refreshBefore: Date
  updatedAt: Date
}>

const subscriptionColumns = {
  id: externalAgentSubscriptions.id,
  eventName: externalAgentSubscriptions.eventName,
  sealed: externalAgentSubscriptions.sealed,
  refreshBefore: externalAgentSubscriptions.refreshBefore,
  updatedAt: externalAgentSubscriptions.updatedAt,
}

/** Whether this link already proved it owns a callback (by its hash) since `since`. */
export async function externalAgentCallbackVerified(
  database: AgentHqDatabase,
  input: Readonly<{ connectionId: string; callbackDigest: string; since: Date }>
): Promise<boolean> {
  const [row] = await database
    .select({ id: externalAgentSubscriptions.id })
    .from(externalAgentSubscriptions)
    .where(
      and(
        eq(externalAgentSubscriptions.connectionId, input.connectionId),
        eq(externalAgentSubscriptions.callbackDigest, input.callbackDigest),
        gt(externalAgentSubscriptions.verifiedAt, input.since)
      )
    )
    .limit(1)
  return Boolean(row)
}

/**
 * Creates or refreshes a subscription; the same id is the same subscription, with a new seal. The
 * link's other expired subscriptions go, and a new one past EXTERNAL_AGENT_SUBSCRIPTIONS_MAX live
 * ones is refused; refreshing one the link already has always works.
 */
export async function saveExternalAgentSubscription(
  database: AgentHqDatabase,
  {
    now,
    ...input
  }: Readonly<{
    id: string
    connectionId: string
    eventName: string
    callbackDigest: string
    sealed: ExternalAgentSeal
    refreshBefore: Date
    verifiedAt: Date
    now: Date
  }>
): Promise<ExternalAgentSubscriptionRecord> {
  return database.transaction(async (transaction) => {
    // One link's subscriptions are counted under a lock on its row, so two cannot both take the
    // last place.
    await transaction
      .select({ id: externalAgentConnections.id })
      .from(externalAgentConnections)
      .where(eq(externalAgentConnections.id, input.connectionId))
      .for('update')
    const others = and(
      eq(externalAgentSubscriptions.connectionId, input.connectionId),
      ne(externalAgentSubscriptions.id, input.id)
    )
    // The one being refreshed stays even when it expired: it knows when its callback was checked.
    await transaction
      .delete(externalAgentSubscriptions)
      .where(and(others, lte(externalAgentSubscriptions.refreshBefore, now)))
    const [known] = await transaction
      .select({ id: externalAgentSubscriptions.id })
      .from(externalAgentSubscriptions)
      .where(
        and(
          eq(externalAgentSubscriptions.connectionId, input.connectionId),
          eq(externalAgentSubscriptions.id, input.id)
        )
      )
    if (
      !known &&
      (await transaction.$count(externalAgentSubscriptions, others)) >=
        EXTERNAL_AGENT_SUBSCRIPTIONS_MAX
    )
      throw new ExternalAgentSubscriptionLimitError()
    const [row] = await transaction
      .insert(externalAgentSubscriptions)
      .values(input)
      .onConflictDoUpdate({
        target: externalAgentSubscriptions.id,
        set: {
          sealed: input.sealed,
          refreshBefore: input.refreshBefore,
          verifiedAt: sql`greatest(${externalAgentSubscriptions.verifiedAt}, ${input.verifiedAt.toISOString()}::timestamptz)`,
          updatedAt: sql`now()`,
        },
        where: eq(externalAgentSubscriptions.connectionId, input.connectionId),
      })
      .returning(subscriptionColumns)
    if (!row) throw new Error('External agent subscription belongs to another link')
    return row
  })
}

/** Ends a subscription of this link; ending one that is gone is fine. */
export async function deleteExternalAgentSubscription(
  database: AgentHqDatabase,
  input: Readonly<{ connectionId: string; id: string }>
): Promise<void> {
  await database
    .delete(externalAgentSubscriptions)
    .where(
      and(
        eq(externalAgentSubscriptions.connectionId, input.connectionId),
        eq(externalAgentSubscriptions.id, input.id)
      )
    )
}

/** The live subscriptions of one of the person's links, newest first, for their device. */
export async function listExternalAgentSubscriptions(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  connectionId: string,
  now: Date
): Promise<ExternalAgentSubscriptionRecord[] | undefined> {
  const connection = await ownedConnection(database, principal, connectionId)
  if (!connection) return undefined
  if (connection.state === 'revoked') return []
  return database
    .select(subscriptionColumns)
    .from(externalAgentSubscriptions)
    .where(
      and(
        eq(externalAgentSubscriptions.connectionId, connectionId),
        gt(externalAgentSubscriptions.refreshBefore, now)
      )
    )
    .orderBy(desc(externalAgentSubscriptions.updatedAt))
    .limit(10)
}

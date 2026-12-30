import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { unionAll } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase } from './connection'
import type {
  ExternalAgentConnectionState,
  ExternalAgentDeliveryPurpose,
  ExternalAgentProvider,
  ExternalAgentReplyRefusal,
} from './external-agents'
import {
  externalAgentConnections,
  externalAgentDeliveries,
  externalAgentOAuthGrants,
} from './schema'

// The two reads the MCP relay makes on every tool call: whose link a bearer is, and which delivery a
// reply's claim names. Each is one statement, which their unit tests count.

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

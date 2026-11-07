/*
 * Server-side grant targets for the group grant routes (M15 #1178).
 *
 * The standing read publishes standing, never authority: no grant id and no
 * revision ever reaches a client. A client that wants to revoke a member's
 * participation, or to share earlier material with them, therefore names the
 * member, not the grant, and the server resolves which stored grant that
 * means. This module is that resolution.
 *
 * - A participant resolves to the grant that governs their participation in
 *   this exact group: the audience grant for a human, the enlistment grant
 *   for an Agent. Nothing is resolved by name; a stable id is the only key.
 * - A sharing grant is identified by (participant, scope). Its id is
 *   deterministic, so re-sharing the same scope with the same participant
 *   addresses the same row, and the next issuance is the stored revision + 1:
 *   a share after a revocation supersedes the revoked row instead of being
 *   ignored as stale.
 * - Resolution reads; it never writes and it never decides authority. The
 *   store operations that act on the resolved grant (`revokeGroupGrant`,
 *   `shareGroupHistory`) prove group-management authority in their own
 *   transaction.
 */
import { and, eq } from 'drizzle-orm'

import type { ConversationParticipantRef, GroupSharingScope } from '@adea-ai/types'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import type { GroupGrantKind } from './group-channels'
import { groupAudienceGrants, groupEnlistmentGrants, groupSharingGrants } from './schema'

/** One stored grant, as the server addresses it. Never sent to a client. */
export type GroupGrantTarget = Readonly<{
  grantId: string
  kind: GroupGrantKind
  /** The stored revision. */
  revision: number
  /** Whether the stored row is already revoked. */
  revoked: boolean
}>

/** Deterministic id of a sharing grant for one participant and one scope. */
export function sharingGrantIdFor(
  participant: ConversationParticipantRef,
  scope: GroupSharingScope
): string {
  const key =
    participant.kind === 'user' ? `user:${participant.userId}` : `agent:${participant.agentId}`
  return `sharing:${scope}:${key}`
}

/**
 * The grant that governs one participant's participation in one group: the
 * audience grant of a human, the enlistment grant of an Agent. `null` when
 * the group holds none for them.
 */
export async function findGroupParticipationGrant(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  participant: ConversationParticipantRef
): Promise<GroupGrantTarget | null> {
  if (participant.kind === 'user') {
    const [row] = await database
      .select({
        grantId: groupAudienceGrants.grantId,
        revision: groupAudienceGrants.revision,
        revokedAt: groupAudienceGrants.revokedAt,
      })
      .from(groupAudienceGrants)
      .where(
        and(
          eq(groupAudienceGrants.workspaceId, workspaceId),
          eq(groupAudienceGrants.channelId, channelId),
          eq(groupAudienceGrants.userId, participant.userId)
        )
      )
      .limit(1)
    return row
      ? {
          grantId: row.grantId,
          kind: 'audience',
          revision: row.revision,
          revoked: row.revokedAt !== null,
        }
      : null
  }
  const [row] = await database
    .select({
      grantId: groupEnlistmentGrants.grantId,
      revision: groupEnlistmentGrants.revision,
      revokedAt: groupEnlistmentGrants.revokedAt,
    })
    .from(groupEnlistmentGrants)
    .where(
      and(
        eq(groupEnlistmentGrants.workspaceId, workspaceId),
        eq(groupEnlistmentGrants.channelId, channelId),
        eq(groupEnlistmentGrants.agentId, participant.agentId)
      )
    )
    .limit(1)
  return row
    ? {
        grantId: row.grantId,
        kind: 'enlistment',
        revision: row.revision,
        revoked: row.revokedAt !== null,
      }
    : null
}

/** The stored sharing grant for one participant and one scope, or `null`. */
export async function findGroupSharingGrant(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  channelId: string,
  participant: ConversationParticipantRef,
  scope: GroupSharingScope
): Promise<GroupGrantTarget | null> {
  const grantId = sharingGrantIdFor(participant, scope)
  const [row] = await database
    .select({
      revision: groupSharingGrants.revision,
      revokedAt: groupSharingGrants.revokedAt,
    })
    .from(groupSharingGrants)
    .where(
      and(
        eq(groupSharingGrants.workspaceId, workspaceId),
        eq(groupSharingGrants.channelId, channelId),
        eq(groupSharingGrants.grantId, grantId)
      )
    )
    .limit(1)
  return row
    ? { grantId, kind: 'sharing', revision: row.revision, revoked: row.revokedAt !== null }
    : null
}

// Atomic group roster replacement: keep operation ordering, grants and admissions in sync.
import type { ConversationParticipantRef, UserPrincipalRef } from '@adea-ai/types'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type { AgentHqDatabase } from '../connection'
import {
  channelParticipants,
  channels,
  groupAdmissions,
  groupAudienceGrants,
  groupEnlistmentGrants,
  legacyAudienceQuarantine,
} from '../schema'
import { stableKey } from '../stable-hash'
import { requireChannel, requireChannelProjectWrite } from './channel-access'
import { channelSummary } from './channel-summaries'
import {
  requireMembership,
  requireGroupMutationStanding,
  validateParticipants,
} from './participant-authorization'

export async function setChannelParticipants(
  database: AgentHqDatabase,
  workspaceId: string,
  channelId: string,
  principal: UserPrincipalRef,
  participants: readonly ConversationParticipantRef[],
  expectedVersion: number
) {
  return database.transaction(async (transaction) => {
    await requireMembership(transaction, workspaceId, principal)
    // Readers acquire the channel before participant rows. Take the same lock first so a
    // roster replacement cannot hold participants while waiting for a history-reader's channel.
    const channel = await requireChannel(transaction, workspaceId, channelId, { forUpdate: true })
    if (channel.kind !== 'group') throw new Error('Channel participant policy conflict')
    await requireGroupMutationStanding(transaction, workspaceId, channelId, principal)
    await requireChannelProjectWrite(transaction, workspaceId, channel, principal)
    if (channel.version !== expectedVersion) throw new Error('Channel version conflict')
    const unique = new Map(participants.map((entry) => [stableKey(entry), entry])).values()
    const normalized = [...unique]
    await validateParticipants(transaction, workspaceId, normalized)
    if (normalized.length) {
      const userIds = normalized.flatMap((participant) =>
        participant.kind === 'user' ? [participant.userId] : []
      )
      const agentIds = normalized.flatMap((participant) =>
        participant.kind === 'agent' ? [participant.agentId] : []
      )
      const quarantined = await transaction
        .select({ id: legacyAudienceQuarantine.id })
        .from(legacyAudienceQuarantine)
        .where(
          and(
            eq(legacyAudienceQuarantine.workspaceId, workspaceId),
            eq(legacyAudienceQuarantine.channelId, channelId),
            or(
              ...(userIds.length
                ? [
                    and(
                      eq(legacyAudienceQuarantine.principalKind, 'user'),
                      inArray(legacyAudienceQuarantine.principalId, userIds)
                    )!,
                  ]
                : []),
              ...(agentIds.length
                ? [
                    and(
                      eq(legacyAudienceQuarantine.principalKind, 'agent'),
                      inArray(legacyAudienceQuarantine.principalId, agentIds)
                    )!,
                  ]
                : [])
            )
          )
        )
        .limit(1)
      if (quarantined.length) throw new Error('Conversation participant unavailable')
    }
    await transaction.delete(channelParticipants).where(
      and(
        eq(channelParticipants.workspaceId, workspaceId),
        eq(channelParticipants.channelId, channelId),
        sql`not exists (
            select 1 from ${legacyAudienceQuarantine}
            where ${legacyAudienceQuarantine.sourceParticipantId} = ${channelParticipants.id}
          )`
      )
    )
    if (normalized.length)
      await transaction.insert(channelParticipants).values(
        normalized.map((participant) => ({
          agentId: participant.kind === 'agent' ? participant.agentId : null,
          channelId,
          principalKind: participant.kind,
          userId: participant.kind === 'user' ? participant.userId : null,
          workspaceId,
        }))
      )
    const [updated] = await transaction
      .update(channels)
      .set({ updatedAt: new Date(), version: channel.version + 1 })
      .where(
        and(
          eq(channels.id, channelId),
          eq(channels.workspaceId, workspaceId),
          eq(channels.version, expectedVersion)
        )
      )
      .returning()
    if (!updated) throw new Error('Channel version conflict')
    // Keep canonical admissions in step with the legacy roster write:
    // retained members keep their stored join point, newcomers join at the
    // frontier under implicit membership grants, removals lose admissions.
    // Strict caller-supplied grants remain the HTTP boundary's requirement.
    const now = new Date().toISOString()
    const [storedAdmissions, audienceRows, enlistmentRows] = await Promise.all([
      transaction
        .select()
        .from(groupAdmissions)
        .where(
          and(
            eq(groupAdmissions.workspaceId, workspaceId),
            eq(groupAdmissions.channelId, channelId)
          )
        ),
      transaction
        .select({
          grantId: groupAudienceGrants.grantId,
          revision: groupAudienceGrants.revision,
          userId: groupAudienceGrants.userId,
        })
        .from(groupAudienceGrants)
        .where(
          and(
            eq(groupAudienceGrants.workspaceId, workspaceId),
            eq(groupAudienceGrants.channelId, channelId)
          )
        ),
      transaction
        .select({
          agentId: groupEnlistmentGrants.agentId,
          grantId: groupEnlistmentGrants.grantId,
          revision: groupEnlistmentGrants.revision,
        })
        .from(groupEnlistmentGrants)
        .where(
          and(
            eq(groupEnlistmentGrants.workspaceId, workspaceId),
            eq(groupEnlistmentGrants.channelId, channelId)
          )
        ),
    ])
    const storedJoin = new Map(
      storedAdmissions.map((row) => [
        row.principalKind === 'user' ? `user:${row.userId}` : `agent:${row.agentId}`,
        { joinedAt: row.joinedAt, joinedSequence: row.joinedSequence },
      ])
    )
    const audienceGrant = new Map(audienceRows.map((row) => [row.userId, row]))
    const enlistmentGrant = new Map(enlistmentRows.map((row) => [row.agentId, row]))
    const frontier = updated.latestMessageSequence
    const newAudienceGrants: (typeof groupAudienceGrants.$inferInsert)[] = []
    const newEnlistmentGrants: (typeof groupEnlistmentGrants.$inferInsert)[] = []
    for (const participant of normalized) {
      const existing =
        participant.kind === 'user'
          ? audienceGrant.get(participant.userId)
          : enlistmentGrant.get(participant.agentId)
      if (existing) continue
      if (participant.kind === 'user')
        newAudienceGrants.push({
          channelId,
          expiresAt: null,
          grantId: `implicit:member:${participant.userId}`,
          issuedAt: now,
          revision: 1,
          revokedAt: null,
          userId: participant.userId,
          workspaceId,
        })
      else
        newEnlistmentGrants.push({
          agentId: participant.agentId,
          channelId,
          expiresAt: null,
          grantId: `implicit:member:${participant.agentId}`,
          issuedAt: now,
          revision: 1,
          revokedAt: null,
          workspaceId,
        })
    }
    if (newAudienceGrants.length)
      await transaction.insert(groupAudienceGrants).values(newAudienceGrants).onConflictDoNothing()
    if (newEnlistmentGrants.length)
      await transaction
        .insert(groupEnlistmentGrants)
        .values(newEnlistmentGrants)
        .onConflictDoNothing()
    await transaction
      .delete(groupAdmissions)
      .where(
        and(eq(groupAdmissions.workspaceId, workspaceId), eq(groupAdmissions.channelId, channelId))
      )
    if (normalized.length)
      await transaction.insert(groupAdmissions).values(
        normalized.map((participant) => {
          const key =
            participant.kind === 'user'
              ? `user:${participant.userId}`
              : `agent:${participant.agentId}`
          const join = storedJoin.get(key) ?? {
            joinedAt: now,
            joinedSequence: frontier + 1,
          }
          const grant =
            participant.kind === 'user'
              ? audienceGrant.get(participant.userId)
              : enlistmentGrant.get(participant.agentId)
          const grantId =
            grant?.grantId ??
            (participant.kind === 'user'
              ? `implicit:member:${participant.userId}`
              : `implicit:member:${participant.agentId}`)
          return {
            agentId: participant.kind === 'agent' ? participant.agentId : null,
            authGrantId: grantId,
            authGroupId: channelId,
            authRevision: grant?.revision ?? 1,
            channelId,
            joinedAt: join.joinedAt,
            joinedSequence: join.joinedSequence,
            principalKind: participant.kind,
            userId: participant.kind === 'user' ? participant.userId : null,
            workspaceId,
          }
        })
      )
    return channelSummary(transaction, updated)
  })
}

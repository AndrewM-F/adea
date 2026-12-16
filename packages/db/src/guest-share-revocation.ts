import { and, eq, isNull, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { conversationGuestShares } from './schema'

/**
 * Stops the guest links (#409) of a workspace, or of one member in it, inside the caller's
 * transaction: archive, a deletion request and a membership removal end the owner's right to show
 * the conversation, so the links end with it and their ciphertext goes at once. Kept apart from
 * `guest-shares.ts` so the workspace lifecycle can call it without importing the conversation
 * readers.
 */
export async function revokeWorkspaceGuestShares(
  database: AgentHqDatabase | AgentHqTransaction,
  workspaceId: string,
  ownerUserId?: string,
  now = new Date()
): Promise<number> {
  const revoked = await database
    .update(conversationGuestShares)
    .set({ revokedAt: now, sealed: null })
    .where(
      and(
        eq(conversationGuestShares.workspaceId, workspaceId),
        isNull(conversationGuestShares.revokedAt),
        ownerUserId ? eq(conversationGuestShares.ownerUserId, ownerUserId) : sql`true`
      )
    )
    .returning({ id: conversationGuestShares.id })
  return revoked.length
}

/**
 * Stops every guest link one person made, in every workspace, inside the caller's transaction:
 * deleting the account ends what it shows to guests along with its memberships.
 */
export async function revokeOwnerGuestShares(
  database: AgentHqDatabase | AgentHqTransaction,
  ownerUserId: string,
  now = new Date()
): Promise<number> {
  const revoked = await database
    .update(conversationGuestShares)
    .set({ revokedAt: now, sealed: null })
    .where(
      and(
        eq(conversationGuestShares.ownerUserId, ownerUserId),
        isNull(conversationGuestShares.revokedAt)
      )
    )
    .returning({ id: conversationGuestShares.id })
  return revoked.length
}

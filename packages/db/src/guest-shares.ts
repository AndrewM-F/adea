import type { UserPrincipalRef } from '@adea-ai/types'
import { and, asc, count, eq, gt, isNull, or, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { requireChannelAccess } from './conversations/channels'
import { requireMembership } from './conversations/shared'
import { conversationGuestFeedback, conversationGuestShares } from './schema'

/**
 * Guest shares of one conversation (#409). The owner's calls are scoped to the owner and re-check
 * that they can still write the conversation; the guest's calls carry only the link's capability
 * token and the guest browser's binding secret, both as SHA-256 digests. Every refusal a guest can
 * see is the same `missing`, so a wrong token, another browser, a revoked or an expired share and a
 * share whose owner lost the conversation cannot be told apart, and ids cannot be enumerated.
 * Nothing stored here is readable: the snapshot and suggestions are sealed with a key that never
 * leaves the link's fragment.
 */

/** Live shares one conversation may have at once. */
export const GUEST_SHARES_PER_CHANNEL = 5
/** Suggestions one share may hold for the owner at once. */
export const GUEST_FEEDBACK_PENDING_MAX = 10
/** Opens from another browser a share tolerates before it closes itself. */
export const GUEST_SHARE_REFUSED_OPENS_MAX = 5
/** The longest a share may live. */
export const GUEST_SHARE_MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000

export type GuestShareRecord = Readonly<{
  id: string
  workspaceId: string
  channelId: string
  allowFeedback: boolean
  expiresAt: Date
  revokedAt: Date | null
  firstOpenedAt: Date | null
  lastOpenedAt: Date | null
  openCount: number
  bound: boolean
  createdAt: Date
}>

export type GuestFeedbackRecord = Readonly<{
  id: string
  shareId: string
  sealed: string
  createdAt: Date
}>

export class GuestShareLimitError extends Error {
  constructor(readonly limit: 'shares' | 'feedback') {
    super(`Guest share ${limit} limit reached`)
    this.name = 'GuestShareLimitError'
  }
}

type ShareRow = typeof conversationGuestShares.$inferSelect

function shareRecord(row: ShareRow): GuestShareRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    channelId: row.channelId,
    allowFeedback: row.allowFeedback,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    firstOpenedAt: row.firstOpenedAt,
    lastOpenedAt: row.lastOpenedAt,
    openCount: row.openCount,
    bound: row.guestBindingDigest !== null,
    createdAt: row.createdAt,
  }
}

const live = (now: Date) =>
  and(isNull(conversationGuestShares.revokedAt), gt(conversationGuestShares.expiresAt, now))

/** The owner shares a conversation they can write; the snapshot arrives already sealed. */
export async function createGuestShare(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  input: Readonly<{
    workspaceId: string
    channelId: string
    tokenDigest: string
    sealed: string
    expiresAt: Date
    allowFeedback: boolean
  }>,
  now = new Date()
): Promise<GuestShareRecord> {
  return database.transaction(async (tx) => {
    await requireMembership(tx, input.workspaceId, principal)
    await requireChannelAccess(tx, input.workspaceId, input.channelId, principal, 'write')
    const [{ value: active } = { value: 0 }] = await tx
      .select({ value: count() })
      .from(conversationGuestShares)
      .where(
        and(
          eq(conversationGuestShares.workspaceId, input.workspaceId),
          eq(conversationGuestShares.channelId, input.channelId),
          live(now)
        )
      )
    if (active >= GUEST_SHARES_PER_CHANNEL) throw new GuestShareLimitError('shares')
    const [row] = await tx
      .insert(conversationGuestShares)
      .values({
        workspaceId: input.workspaceId,
        channelId: input.channelId,
        ownerUserId: principal.userId,
        tokenDigest: input.tokenDigest,
        sealed: input.sealed,
        expiresAt: input.expiresAt,
        allowFeedback: input.allowFeedback,
      })
      .returning()
    return shareRecord(row!)
  })
}

/** The owner's own shares of one conversation, newest first. */
export async function listGuestShares(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  channelId: string
): Promise<GuestShareRecord[]> {
  await requireMembership(database, workspaceId, principal)
  await requireChannelAccess(database, workspaceId, channelId, principal, 'read')
  const rows = await database
    .select()
    .from(conversationGuestShares)
    .where(
      and(
        eq(conversationGuestShares.workspaceId, workspaceId),
        eq(conversationGuestShares.channelId, channelId),
        eq(conversationGuestShares.ownerUserId, principal.userId)
      )
    )
    .orderBy(sql`${conversationGuestShares.createdAt} desc`)
    .limit(50)
  return rows.map(shareRecord)
}

/** Stops a share at once and drops its sealed snapshot. Only its owner can. */
export async function revokeGuestShare(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  shareId: string,
  now = new Date()
): Promise<GuestShareRecord | undefined> {
  const [row] = await database
    .update(conversationGuestShares)
    .set({ revokedAt: sql`coalesce(${conversationGuestShares.revokedAt}, ${now})`, sealed: null })
    .where(
      and(
        eq(conversationGuestShares.id, shareId),
        eq(conversationGuestShares.workspaceId, workspaceId),
        eq(conversationGuestShares.ownerUserId, principal.userId)
      )
    )
    .returning()
  return row ? shareRecord(row) : undefined
}

export type GuestShareOpen =
  | Readonly<{ status: 'open'; sealed: string; expiresAt: Date; allowFeedback: boolean }>
  | Readonly<{ status: 'missing' }>

/** Whether the share's owner can still read the conversation it was made from. */
async function ownerStillReads(database: AgentHqDatabase, row: ShareRow): Promise<boolean> {
  try {
    const owner: UserPrincipalRef = { kind: 'user', userId: row.ownerUserId }
    await requireMembership(database, row.workspaceId, owner)
    await requireChannelAccess(database, row.workspaceId, row.channelId, owner, 'read')
    return true
  } catch {
    return false
  }
}

/**
 * The guest opens a share: the token must match, the share must be live, its owner must still read
 * the conversation, and the browser must be the one the share was first opened in (the first open
 * binds it, atomically). A browser that is not that one counts against the share and closes it
 * after GUEST_SHARE_REFUSED_OPENS_MAX tries.
 */
export async function openGuestShare(
  database: AgentHqDatabase,
  input: Readonly<{ shareId: string; tokenDigest: string; bindingDigest: string }>,
  now = new Date()
): Promise<GuestShareOpen> {
  const [row] = await database
    .select()
    .from(conversationGuestShares)
    .where(
      and(
        eq(conversationGuestShares.id, input.shareId),
        eq(conversationGuestShares.tokenDigest, input.tokenDigest)
      )
    )
    .limit(1)
  if (!row || row.revokedAt || !row.sealed) return { status: 'missing' }
  if (row.expiresAt <= now) {
    // Expired: nothing is kept that a later open could reach.
    await database
      .update(conversationGuestShares)
      .set({ sealed: null })
      .where(eq(conversationGuestShares.id, row.id))
    return { status: 'missing' }
  }
  if (!(await ownerStillReads(database, row))) return { status: 'missing' }
  const [bound] = await database
    .update(conversationGuestShares)
    .set({
      guestBindingDigest: sql`coalesce(${conversationGuestShares.guestBindingDigest}, ${input.bindingDigest})`,
      firstOpenedAt: sql`coalesce(${conversationGuestShares.firstOpenedAt}, ${now})`,
      lastOpenedAt: now,
      openCount: sql`${conversationGuestShares.openCount} + 1`,
    })
    .where(
      and(
        eq(conversationGuestShares.id, row.id),
        live(now),
        or(
          isNull(conversationGuestShares.guestBindingDigest),
          eq(conversationGuestShares.guestBindingDigest, input.bindingDigest)
        )
      )
    )
    .returning()
  if (bound?.sealed)
    return {
      status: 'open',
      sealed: bound.sealed,
      expiresAt: bound.expiresAt,
      allowFeedback: bound.allowFeedback,
    }
  // Another browser holds the share: count it, and close the share past the bound.
  await database
    .update(conversationGuestShares)
    .set({
      refusedOpens: sql`${conversationGuestShares.refusedOpens} + 1`,
      revokedAt: sql`case when ${conversationGuestShares.refusedOpens} + 1 >= ${GUEST_SHARE_REFUSED_OPENS_MAX} then ${now} else ${conversationGuestShares.revokedAt} end`,
      sealed: sql`case when ${conversationGuestShares.refusedOpens} + 1 >= ${GUEST_SHARE_REFUSED_OPENS_MAX} then null else ${conversationGuestShares.sealed} end`,
    })
    .where(and(eq(conversationGuestShares.id, row.id), live(now)))
  return { status: 'missing' }
}

/**
 * A guest leaves a sealed suggestion on a share that allows it, from the browser the share is
 * bound to. It waits for the owner; it is never sent or run.
 */
export async function submitGuestFeedback(
  database: AgentHqDatabase,
  input: Readonly<{ shareId: string; tokenDigest: string; bindingDigest: string; sealed: string }>,
  now = new Date()
): Promise<'queued' | 'missing'> {
  return database.transaction(async (tx) => {
    const [share] = await tx
      .select()
      .from(conversationGuestShares)
      .where(
        and(
          eq(conversationGuestShares.id, input.shareId),
          eq(conversationGuestShares.tokenDigest, input.tokenDigest),
          eq(conversationGuestShares.guestBindingDigest, input.bindingDigest),
          eq(conversationGuestShares.allowFeedback, true),
          live(now)
        )
      )
      .limit(1)
      .for('update')
    if (!share) return 'missing'
    const [{ value: pending } = { value: 0 }] = await tx
      .select({ value: count() })
      .from(conversationGuestFeedback)
      .where(
        and(
          eq(conversationGuestFeedback.shareId, share.id),
          eq(conversationGuestFeedback.state, 'pending')
        )
      )
    if (pending >= GUEST_FEEDBACK_PENDING_MAX) throw new GuestShareLimitError('feedback')
    await tx.insert(conversationGuestFeedback).values({ shareId: share.id, sealed: input.sealed })
    return 'queued'
  })
}

/** The suggestions waiting on one of the owner's shares, oldest first. */
export async function listGuestFeedback(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  shareId: string
): Promise<GuestFeedbackRecord[] | undefined> {
  const [share] = await database
    .select({ id: conversationGuestShares.id })
    .from(conversationGuestShares)
    .where(
      and(
        eq(conversationGuestShares.id, shareId),
        eq(conversationGuestShares.workspaceId, workspaceId),
        eq(conversationGuestShares.ownerUserId, principal.userId)
      )
    )
    .limit(1)
  if (!share) return undefined
  const rows = await database
    .select()
    .from(conversationGuestFeedback)
    .where(
      and(
        eq(conversationGuestFeedback.shareId, share.id),
        eq(conversationGuestFeedback.state, 'pending')
      )
    )
    .orderBy(asc(conversationGuestFeedback.createdAt))
    .limit(GUEST_FEEDBACK_PENDING_MAX)
  return rows.map((row) => ({
    id: row.id,
    shareId: row.shareId,
    sealed: row.sealed,
    createdAt: row.createdAt,
  }))
}

/** The owner's decision on one suggestion: put in their own draft, or dismissed. */
export async function decideGuestFeedback(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  feedbackId: string,
  decision: 'used' | 'dismissed',
  now = new Date()
): Promise<boolean> {
  const owned = database
    .select({ id: conversationGuestShares.id })
    .from(conversationGuestShares)
    .where(
      and(
        eq(conversationGuestShares.workspaceId, workspaceId),
        eq(conversationGuestShares.ownerUserId, principal.userId)
      )
    )
  const rows = await database
    .update(conversationGuestFeedback)
    .set({ state: decision, decidedAt: now })
    .where(
      and(
        eq(conversationGuestFeedback.id, feedbackId),
        eq(conversationGuestFeedback.state, 'pending'),
        sql`${conversationGuestFeedback.shareId} in ${owned}`
      )
    )
    .returning({ id: conversationGuestFeedback.id })
  return rows.length > 0
}

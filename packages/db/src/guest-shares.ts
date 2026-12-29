import type { UserPrincipalRef } from '@adea-ai/types'
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  desc,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase } from './connection'
import { requireChannelAccess } from './conversations/channels'
import type { Database } from './conversations/shared'
import {
  GUEST_SHARE_EVENT_RETENTION_MS,
  guestSharesAllowed,
  type GuestShareEventKind,
  recordGuestShareEvents,
} from './guest-share-events'
import { revokeWorkspaceGuestShares } from './guest-share-revocation'
import {
  conversationGuestFeedback,
  conversationGuestShareEvents,
  conversationGuestShares,
  users,
  workspaceGuestSharePolicies,
  workspaceMemberships,
  workspaces,
} from './schema'
import { personName } from './user-profiles'
import { lockWorkspaceMembership } from './workspaces'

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
/** Live shares one person may have at once, across every workspace. */
export const GUEST_SHARES_LIVE_PER_OWNER = 20
/** Live shares one workspace may have at once, across its members. */
export const GUEST_SHARES_LIVE_PER_WORKSPACE = 50
/** Shares one person may make in a day, revoked ones included. */
export const GUEST_SHARES_CREATED_PER_OWNER_PER_DAY = 30
/** Shares one workspace may make in a day, revoked ones included. */
export const GUEST_SHARES_CREATED_PER_WORKSPACE_PER_DAY = 100
/** Suggestions one share may hold for the owner at once. */
export const GUEST_FEEDBACK_PENDING_MAX = 10
/** Opens from another browser a share tolerates before it closes itself. */
export const GUEST_SHARE_REFUSED_OPENS_MAX = 5
/** How long an ended share's row (no ciphertext, no suggestions) stays for the owner's list. */
export const GUEST_SHARE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Rows one sweep touches per statement, so a list never waits on a large backlog. */
export const GUEST_SHARE_SWEEP_BATCH = 200
const DAY_MS = 24 * 60 * 60 * 1000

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

/**
 * `shares`: this conversation has its live links. `owner_live`: that person has their live links.
 * `owner`: that person made their day's links. `workspace`: the workspace reached its live cap or
 * its day's count. `feedback`: the share holds its waiting suggestions.
 */
export type GuestShareLimit = 'shares' | 'owner_live' | 'owner' | 'workspace' | 'feedback'

export class GuestShareLimitError extends Error {
  constructor(readonly limit: GuestShareLimit) {
    super(`Guest share ${limit} limit reached`)
    this.name = 'GuestShareLimitError'
  }
}

/** The workspace's owners or admins turned guest links off (#409 F5). */
export class GuestSharesDisabledError extends Error {
  constructor() {
    super('Guest links are off in this workspace')
    this.name = 'GuestSharesDisabledError'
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

/** A time as a bound timestamptz: raw `sql` fragments do not run a column's date mapper. */
const at = (date: Date) => sql`${date.toISOString()}::timestamptz`

const live = (now: Date) =>
  and(isNull(conversationGuestShares.revokedAt), gt(conversationGuestShares.expiresAt, now))

/**
 * The person is a member of a workspace that is neither archived nor waiting for deletion. A
 * temporary (unclaimed) account is answered too, so the caller can refuse it where it must.
 */
async function requireLiveMembership(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
): Promise<Readonly<{ temporary: boolean }>> {
  const [membership] = await database
    .select({ temporary: users.isTemporary })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaceMemberships.workspaceId, workspaces.id))
    .innerJoin(users, eq(workspaceMemberships.userId, users.id))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId),
        isNull(workspaces.deletedAt),
        isNull(workspaces.deletionRequestedAt)
      )
    )
    .limit(1)
  if (!membership) throw new Error('Channel unavailable')
  return membership
}

/**
 * The owner still reads the conversation: a member of the live workspace who can read the
 * channel. Every guest call and every owner read of a share's suggestions asks again.
 */
async function ownerStillReads(
  database: Database,
  share: Readonly<{ workspaceId: string; channelId: string; ownerUserId: string }>
): Promise<boolean> {
  try {
    const owner: UserPrincipalRef = { kind: 'user', userId: share.ownerUserId }
    await requireLiveMembership(database, share.workspaceId, owner)
    await requireChannelAccess(database, share.workspaceId, share.channelId, owner, 'read')
    // Switching links off revokes them all at once; this covers a share that races the switch.
    return await guestSharesAllowed(database, share.workspaceId)
  } catch {
    return false
  }
}

const counted = (filter: SQL) => sql<number>`count(*) filter (where ${filter})`.mapWith(Number)

/** Counts that bound how many shares a person and a workspace make and keep. */
async function shareCounts(
  database: Database,
  input: Readonly<{ workspaceId: string; channelId: string; ownerUserId: string }>,
  now: Date
) {
  const shares = conversationGuestShares
  const isLive = sql`${shares.revokedAt} is null and ${shares.expiresAt} > ${at(now)}`
  const recent = sql`${shares.createdAt} > ${at(new Date(now.getTime() - DAY_MS))}`
  const mine = sql`${shares.ownerUserId} = ${input.ownerUserId}`
  const here = sql`${shares.workspaceId} = ${input.workspaceId}`
  const [row] = await database
    .select({
      channelLive: counted(sql`${here} and ${shares.channelId} = ${input.channelId} and ${isLive}`),
      ownerLive: counted(sql`${mine} and ${isLive}`),
      workspaceLive: counted(sql`${here} and ${isLive}`),
      ownerRecent: counted(sql`${mine} and ${recent}`),
      workspaceRecent: counted(sql`${here} and ${recent}`),
    })
    .from(shares)
    .where(or(eq(shares.ownerUserId, input.ownerUserId), eq(shares.workspaceId, input.workspaceId)))
  return (
    row ?? { channelLive: 0, ownerLive: 0, workspaceLive: 0, ownerRecent: 0, workspaceRecent: 0 }
  )
}

/**
 * The owner shares a conversation they can write; the snapshot arrives already sealed. A temporary
 * account, an archived workspace and one waiting for deletion are refused. The workspace's and then
 * the owner's advisory locks serialize the counts with the insert, so concurrent creates cannot pass
 * a cap together; the order is always workspace then owner, so two creates never wait on each other
 * in a cycle.
 */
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
    // The workspace row, then the membership, held FOR SHARE until the share is in: an archive, a
    // deletion request or a member removal racing this create waits for it (and then revokes the
    // new share) or wins and this create sees it and is refused. The same order `updateWorkspace`
    // takes them in.
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, input.workspaceId),
          isNull(workspaces.deletedAt),
          isNull(workspaces.deletionRequestedAt)
        )
      )
      .for('share')
      .limit(1)
    if (!workspace) throw new Error('Channel unavailable')
    if (!(await lockWorkspaceMembership(tx, input.workspaceId, principal.userId, 'authorize')))
      throw new Error('Channel unavailable')
    const membership = await requireLiveMembership(tx, input.workspaceId, principal)
    if (membership.temporary) throw new Error('Channel unavailable')
    await requireChannelAccess(tx, input.workspaceId, input.channelId, principal, 'write')
    // The switch takes the workspace row FOR UPDATE, so it waits for this create or this create
    // waits for it and sees links off.
    if (!(await guestSharesAllowed(tx, input.workspaceId))) throw new GuestSharesDisabledError()
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`guest-shares:workspace:${input.workspaceId}`}, 0))`
    )
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`guest-shares:owner:${principal.userId}`}, 0))`
    )
    // The same request sent again carries the same token: it is answered with the link it made.
    const [made] = await tx
      .select()
      .from(conversationGuestShares)
      .where(
        and(
          eq(conversationGuestShares.tokenDigest, input.tokenDigest),
          eq(conversationGuestShares.ownerUserId, principal.userId),
          eq(conversationGuestShares.channelId, input.channelId)
        )
      )
    if (made) return shareRecord(made)
    const counts = await shareCounts(tx, { ...input, ownerUserId: principal.userId }, now)
    if (counts.channelLive >= GUEST_SHARES_PER_CHANNEL) throw new GuestShareLimitError('shares')
    if (counts.ownerLive >= GUEST_SHARES_LIVE_PER_OWNER)
      throw new GuestShareLimitError('owner_live')
    if (counts.ownerRecent >= GUEST_SHARES_CREATED_PER_OWNER_PER_DAY)
      throw new GuestShareLimitError('owner')
    if (
      counts.workspaceLive >= GUEST_SHARES_LIVE_PER_WORKSPACE ||
      counts.workspaceRecent >= GUEST_SHARES_CREATED_PER_WORKSPACE_PER_DAY
    )
      throw new GuestShareLimitError('workspace')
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
        createdAt: now,
      })
      .returning()
    await recordShareEvent(tx, 'created', row!, principal.userId, now)
    return shareRecord(row!)
  })
}

/**
 * Drops what expiry and revoke leave behind, a bounded batch at a time: the ciphertext of expired
 * shares, the suggestions of ended shares and the ones the owner already decided, and the rows of
 * shares that ended more than GUEST_SHARE_RETENTION_MS ago. The Worker's hourly cron runs it until
 * a pass comes back short (`apps/web/src/server/guest-share-sweep.ts`); the owner's list runs one
 * pass too, and a guest's open drops its own expired share's ciphertext. Each statement only
 * touches rows that still need it, so running it again, or alongside another sweep, changes
 * nothing twice.
 */
export async function sweepGuestShares(
  database: AgentHqDatabase,
  now = new Date()
): Promise<Readonly<{ expired: number; feedback: number; deleted: number; events: number }>> {
  const shares = conversationGuestShares
  const feedback = conversationGuestFeedback
  const expiredIds = database
    .select({ id: shares.id })
    .from(shares)
    .where(and(isNotNull(shares.sealed), lte(shares.expiresAt, now)))
    .limit(GUEST_SHARE_SWEEP_BATCH)
  const expired = await database
    .update(shares)
    .set({ sealed: null })
    .where(inArray(shares.id, expiredIds))
    .returning({ id: shares.id })
  const doneIds = database
    .select({ id: feedback.id })
    .from(feedback)
    .innerJoin(shares, eq(feedback.shareId, shares.id))
    .where(
      or(ne(feedback.state, 'pending'), isNotNull(shares.revokedAt), lte(shares.expiresAt, now))
    )
    .limit(GUEST_SHARE_SWEEP_BATCH)
  const dropped = await database
    .delete(feedback)
    .where(inArray(feedback.id, doneIds))
    .returning({ id: feedback.id })
  const cutoff = new Date(now.getTime() - GUEST_SHARE_RETENTION_MS)
  const oldIds = database
    .select({ id: shares.id })
    .from(shares)
    .where(sql`coalesce(${shares.revokedAt}, ${shares.expiresAt}) < ${at(cutoff)}`)
    .limit(GUEST_SHARE_SWEEP_BATCH)
  const deleted = await database
    .delete(shares)
    .where(inArray(shares.id, oldIds))
    .returning({ id: shares.id })
  const events = conversationGuestShareEvents
  const oldEventIds = database
    .select({ id: events.id })
    .from(events)
    .where(lte(events.createdAt, new Date(now.getTime() - GUEST_SHARE_EVENT_RETENTION_MS)))
    .limit(GUEST_SHARE_SWEEP_BATCH)
  const forgotten = await database
    .delete(events)
    .where(inArray(events.id, oldEventIds))
    .returning({ id: events.id })
  return {
    expired: expired.length,
    feedback: dropped.length,
    deleted: deleted.length,
    events: forgotten.length,
  }
}

/** The owner's own shares of one conversation, newest first. */
export async function listGuestShares(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  channelId: string,
  now = new Date()
): Promise<GuestShareRecord[]> {
  await requireLiveMembership(database, workspaceId, principal)
  await requireChannelAccess(database, workspaceId, channelId, principal, 'read')
  // With links off the conversation offers no sharing at all; every link was revoked by the switch.
  if (!(await guestSharesAllowed(database, workspaceId))) throw new Error('Channel unavailable')
  await sweepGuestShares(database, now)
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

/**
 * Stops a share at once and drops its sealed snapshot and waiting suggestions. Only its owner can,
 * and they can even after losing the conversation: stopping a link never shows anything.
 */
export async function revokeGuestShare(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  shareId: string,
  now = new Date()
): Promise<GuestShareRecord | undefined> {
  return database.transaction(async (tx) => {
    const [row] = await tx
      .update(conversationGuestShares)
      .set({
        revokedAt: sql`coalesce(${conversationGuestShares.revokedAt}, ${at(now)})`,
        sealed: null,
      })
      .where(
        and(
          eq(conversationGuestShares.id, shareId),
          eq(conversationGuestShares.workspaceId, workspaceId),
          eq(conversationGuestShares.ownerUserId, principal.userId)
        )
      )
      .returning()
    if (!row) return undefined
    await tx.delete(conversationGuestFeedback).where(eq(conversationGuestFeedback.shareId, row.id))
    // Revoking twice keeps the first time, and the trail keeps one event.
    if (row.revokedAt?.getTime() === now.getTime())
      await recordShareEvent(tx, 'revoked', row, principal.userId, now)
    return shareRecord(row)
  })
}

export type GuestShareOpen =
  | Readonly<{ status: 'open'; sealed: string; expiresAt: Date; allowFeedback: boolean }>
  | Readonly<{ status: 'missing' }>

/** A browser that is not the bound one: counted, and the share closes past the bound. */
async function refuseOpen(database: AgentHqDatabase, shareId: string, now: Date) {
  const shares = conversationGuestShares
  const closes = sql`${shares.refusedOpens} + 1 >= ${GUEST_SHARE_REFUSED_OPENS_MAX}`
  const [row] = await database
    .update(shares)
    .set({
      refusedOpens: sql`${shares.refusedOpens} + 1`,
      revokedAt: sql`case when ${closes} then ${at(now)} else ${shares.revokedAt} end`,
      sealed: sql`case when ${closes} then null else ${shares.sealed} end`,
    })
    .where(and(eq(shares.id, shareId), live(now)))
    .returning()
  // The update only touches a live share, so a revoke time on the answer is this refusal's.
  if (row?.revokedAt) await recordShareEvent(database, 'closed', row, null, now)
}

function recordShareEvent(
  database: Database,
  kind: GuestShareEventKind,
  row: ShareRow,
  actorUserId: string | null,
  now: Date
) {
  return recordGuestShareEvents(
    database,
    kind,
    [{ workspaceId: row.workspaceId, shareId: row.id, ownerUserId: row.ownerUserId }],
    actorUserId,
    now
  )
}

/**
 * The guest opens a share: the token must match, the share must be live, its owner must still read
 * the conversation, and the browser must be the one the share was first opened in (the first open
 * binds it, atomically). A browser that is not that one counts against the share and closes it
 * after GUEST_SHARE_REFUSED_OPENS_MAX tries. A `recheck` (the open page asking again while it
 * shows) never binds and is not counted as an open.
 */
export async function openGuestShare(
  database: AgentHqDatabase,
  input: Readonly<{
    shareId: string
    tokenDigest: string
    bindingDigest: string
    recheck?: boolean
  }>,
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
  if (input.recheck) {
    if (row.guestBindingDigest === null) return { status: 'missing' }
    if (row.guestBindingDigest !== input.bindingDigest) {
      await refuseOpen(database, row.id, now)
      return { status: 'missing' }
    }
    return {
      status: 'open',
      sealed: row.sealed,
      expiresAt: row.expiresAt,
      allowFeedback: row.allowFeedback,
    }
  }
  const [bound] = await database
    .update(conversationGuestShares)
    .set({
      guestBindingDigest: sql`coalesce(${conversationGuestShares.guestBindingDigest}, ${input.bindingDigest})`,
      firstOpenedAt: sql`coalesce(${conversationGuestShares.firstOpenedAt}, ${at(now)})`,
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
  if (bound?.sealed) {
    if (bound.openCount === 1) await recordShareEvent(database, 'opened', bound, null, now)
    return {
      status: 'open',
      sealed: bound.sealed,
      expiresAt: bound.expiresAt,
      allowFeedback: bound.allowFeedback,
    }
  }
  await refuseOpen(database, row.id, now)
  return { status: 'missing' }
}

/**
 * A guest leaves a sealed suggestion on a share that allows it, from the browser the share is
 * bound to, while its owner still reads the conversation. It waits for the owner; it is never sent
 * or run.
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
          isNotNull(conversationGuestShares.sealed),
          live(now)
        )
      )
      .limit(1)
      .for('update')
    if (!share) return 'missing'
    if (!(await ownerStillReads(tx, share))) return 'missing'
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

/** One of the owner's shares in this workspace, while the owner still reads its conversation. */
async function ownedReadableShare(
  database: Database,
  principal: UserPrincipalRef,
  workspaceId: string,
  shareId: string
): Promise<Readonly<{ id: string }> | undefined> {
  const [share] = await database
    .select({
      id: conversationGuestShares.id,
      workspaceId: conversationGuestShares.workspaceId,
      channelId: conversationGuestShares.channelId,
      ownerUserId: conversationGuestShares.ownerUserId,
    })
    .from(conversationGuestShares)
    .where(
      and(
        eq(conversationGuestShares.id, shareId),
        eq(conversationGuestShares.workspaceId, workspaceId),
        eq(conversationGuestShares.ownerUserId, principal.userId)
      )
    )
    .limit(1)
  if (!share || !(await ownerStillReads(database, share))) return undefined
  return share
}

/** The suggestions waiting on one of the owner's shares, oldest first. */
export async function listGuestFeedback(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  shareId: string
): Promise<GuestFeedbackRecord[] | undefined> {
  const share = await ownedReadableShare(database, principal, workspaceId, shareId)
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
  const [item] = await database
    .select({ shareId: conversationGuestFeedback.shareId })
    .from(conversationGuestFeedback)
    .where(eq(conversationGuestFeedback.id, feedbackId))
    .limit(1)
  if (!item) return false
  const share = await ownedReadableShare(database, principal, workspaceId, item.shareId)
  if (!share) return false
  const rows = await database
    .update(conversationGuestFeedback)
    .set({ state: decision, decidedAt: now })
    .where(
      and(
        eq(conversationGuestFeedback.id, feedbackId),
        eq(conversationGuestFeedback.shareId, share.id),
        eq(conversationGuestFeedback.state, 'pending')
      )
    )
    .returning({ id: conversationGuestFeedback.id })
  return rows.length > 0
}

/** Audit events one read returns, newest first. */
export const GUEST_SHARE_EVENTS_LISTED = 100

export type GuestShareEventRecord = Readonly<{
  id: string
  kind: GuestShareEventKind
  shareId: string | null
  ownerName: string | null
  actorName: string | null
  createdAt: Date
}>

export type GuestSharePolicyRecord = Readonly<{
  enabled: boolean
  events: readonly GuestShareEventRecord[]
}>

/**
 * The person is an owner or admin of the live workspace: the only people who see its guest link
 * audit and switch links off or on. Anyone else is refused as `Workspace unavailable`.
 */
async function requireWorkspaceAdmin(
  database: Database,
  workspaceId: string,
  principal: UserPrincipalRef
): Promise<void> {
  const [membership] = await database
    .select({ role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaceMemberships.workspaceId, workspaces.id))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.userId, principal.userId),
        isNull(workspaces.deletedAt),
        isNull(workspaces.deletionRequestedAt)
      )
    )
    .limit(1)
  if (membership?.role !== 'owner' && membership?.role !== 'admin')
    throw new Error('Workspace unavailable')
}

async function guestSharePolicyRecord(
  database: Database,
  workspaceId: string
): Promise<GuestSharePolicyRecord> {
  const events = conversationGuestShareEvents
  const owners = alias(users, 'guest_share_event_owner')
  const actors = alias(users, 'guest_share_event_actor')
  const rows = await database
    .select({
      id: events.id,
      kind: events.kind,
      shareId: events.shareId,
      ownerName: personName(owners),
      actorName: personName(actors),
      createdAt: events.createdAt,
    })
    .from(events)
    .leftJoin(owners, eq(events.ownerUserId, owners.id))
    .leftJoin(actors, eq(events.actorUserId, actors.id))
    .where(eq(events.workspaceId, workspaceId))
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(GUEST_SHARE_EVENTS_LISTED)
  return { enabled: await guestSharesAllowed(database, workspaceId), events: rows }
}

/** Whether the workspace allows guest links, and its recent audit trail. Owners and admins only. */
export async function readGuestSharePolicy(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string
): Promise<GuestSharePolicyRecord> {
  await requireWorkspaceAdmin(database, workspaceId, principal)
  return guestSharePolicyRecord(database, workspaceId)
}

/**
 * An owner or admin turns guest links off or on for the workspace. Off stops every live link at
 * once, as a revoke does, and refuses new ones; on allows new links but revives none. The workspace
 * row is held FOR UPDATE, so a create racing the switch either lands first and is revoked by it or
 * waits and is refused. A switch to the state it already has changes nothing and records nothing.
 */
export async function setGuestSharePolicy(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  workspaceId: string,
  enabled: boolean,
  now = new Date()
): Promise<GuestSharePolicyRecord> {
  return database.transaction(async (tx) => {
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for('update')
      .limit(1)
    if (!workspace) throw new Error('Workspace unavailable')
    await requireWorkspaceAdmin(tx, workspaceId, principal)
    if ((await guestSharesAllowed(tx, workspaceId)) !== enabled) {
      await tx
        .insert(workspaceGuestSharePolicies)
        .values({
          workspaceId,
          guestSharesEnabled: enabled,
          updatedByUserId: principal.userId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: workspaceGuestSharePolicies.workspaceId,
          set: { guestSharesEnabled: enabled, updatedByUserId: principal.userId, updatedAt: now },
        })
      if (!enabled) {
        await revokeWorkspaceGuestShares(tx, workspaceId, undefined, now, principal.userId)
        await tx
          .delete(conversationGuestFeedback)
          .where(
            inArray(
              conversationGuestFeedback.shareId,
              tx
                .select({ id: conversationGuestShares.id })
                .from(conversationGuestShares)
                .where(eq(conversationGuestShares.workspaceId, workspaceId))
            )
          )
      }
      await recordGuestShareEvents(
        tx,
        enabled ? 'enabled' : 'disabled',
        [{ workspaceId, shareId: null, ownerUserId: null }],
        principal.userId,
        now
      )
    }
    return guestSharePolicyRecord(tx, workspaceId)
  })
}

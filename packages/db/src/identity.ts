import type { UserPrincipalRef } from '@adea-ai/types'
import { and, asc, eq, gt, isNull, max, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { personalWorkspaceInTransaction } from './workspaces'
import {
  membershipAndScopeFromJoinedRow,
  type WorkspaceMembershipAndScope,
} from './control-plane-identifiers'
import { workspaceEventsWaiting } from './event-log'
import { grantAuditCte, grantAudited, type WorkspaceGrantAudit } from './workspace-grant-audit'
import {
  addressedAgentTurns,
  agentMemory,
  authIdentities,
  channelParticipants,
  channelReadStates,
  groupAddressRequests,
  groupAdmissions,
  groupAudienceGrants,
  groupSharingGrants,
  leadTurnIntents,
  legacyAudienceQuarantine,
  messageMentions,
  messages,
  projectMembers,
  tasks,
  temporaryUserSessions,
  threadReadStates,
  users,
  workspaceDeletions,
  workspaceMemberships,
  workspaces,
} from './schema'
import { personName } from './user-profiles'

/**
 * The membership read with the workspace event check when one was asked for: `eventsWaiting` is
 * present only for a read whose `afterSequence` was set, and is false without a membership, as
 * `findWorkspaceMembershipAndEvents` answers.
 */
export type PrincipalWorkspaceRead = WorkspaceMembershipAndScope &
  Readonly<{ eventsWaiting?: boolean }>

/**
 * Reads the principal's membership of a workspace in the statement that finds the principal: what
 * `findWorkspaceMembershipAndScope` would answer right after it. `onRead` receives it for each user
 * the lookup matched, and `audit` records the grant of a permission in the same statement.
 */
export type PrincipalWorkspaceAccess = Readonly<{
  audit?: WorkspaceGrantAudit
  /**
   * When set, the same statement also checks whether the workspace's event log holds an event
   * after this sequence, reported as `eventsWaiting` on the read `onRead` receives.
   */
  afterSequence?: number
  onRead: (userId: string, read: PrincipalWorkspaceRead) => void
  workspaceId: string
}>

const accessColumns = {
  controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
  deletionRequestedAt: workspaces.deletionRequestedAt,
  liveWorkspaceId: workspaces.id,
  role: workspaceMemberships.role,
  userId: workspaceMemberships.userId,
  workspaceId: workspaceMemberships.workspaceId,
}

const membershipOf = (workspaceId: string) =>
  and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, users.id))

const liveWorkspaceOfMembership = and(
  eq(workspaces.id, workspaceMemberships.workspaceId),
  isNull(workspaces.deletedAt)
)

export type AuthIdentityKey = Readonly<{
  provider: string
  subject: string
}>

export type NewUserIdentity = Readonly<{
  identity: AuthIdentityKey
  profile?: Readonly<{ displayName?: string }>
}>

/** What the account is called (`personName`); null when it has no name, or is disabled. */
export async function getUserDisplayName(
  database: AgentHqDatabase,
  principal: UserPrincipalRef
): Promise<string | null> {
  const [user] = await database
    .select({ displayName: personName(users) })
    .from(users)
    .where(and(eq(users.id, principal.userId), isNull(users.disabledAt)))
    .limit(1)
  return user?.displayName ?? null
}

export async function setUserDisplayNameIfMissing(
  database: AgentHqDatabase,
  input: Readonly<{ displayName: string; userId: string }>
): Promise<void> {
  await database
    .update(users)
    .set({ displayName: input.displayName })
    .where(and(eq(users.id, input.userId), isNull(users.displayName), isNull(users.disabledAt)))
}

export async function createUserWithAuthIdentity(
  database: AgentHqDatabase,
  input: NewUserIdentity
): Promise<UserPrincipalRef> {
  return database.transaction(async (transaction) => {
    const [user] = await transaction
      .insert(users)
      .values({ displayName: input.profile?.displayName })
      .returning({ id: users.id })
    if (!user) throw new Error('Stable user creation failed')

    await transaction.insert(authIdentities).values({
      provider: input.identity.provider,
      subject: input.identity.subject,
      userId: user.id,
    })

    return Object.freeze({ kind: 'user' as const, userId: user.id })
  })
}

export type TemporaryUserSessionInput = Readonly<{
  credentialDigest: string
  expiresAt: Date
  displayName?: string
}>

export type TemporaryUserSessionRecord = Readonly<{
  expiresAt: string
  principal: UserPrincipalRef
  sessionId: string
}>

export async function createTemporaryUserSession(
  database: AgentHqDatabase,
  input: TemporaryUserSessionInput
): Promise<TemporaryUserSessionRecord> {
  return database.transaction(async (transaction) => {
    const [user] = await transaction
      .insert(users)
      .values({ displayName: input.displayName, isTemporary: true })
      .returning({ id: users.id })
    if (!user) throw new Error('Temporary user creation failed')

    const [session] = await transaction
      .insert(temporaryUserSessions)
      .values({
        credentialDigest: input.credentialDigest,
        expiresAt: input.expiresAt,
        userId: user.id,
      })
      .returning({ id: temporaryUserSessions.id })
    if (!session) throw new Error('Temporary session creation failed')

    return Object.freeze({
      expiresAt: input.expiresAt.toISOString(),
      principal: Object.freeze({ kind: 'user' as const, userId: user.id }),
      sessionId: session.id,
    })
  })
}

export async function resolveTemporaryUserSession(
  database: AgentHqDatabase,
  credentialDigest: string,
  now = new Date(),
  access?: PrincipalWorkspaceAccess
): Promise<UserPrincipalRef | null> {
  const live = and(
    eq(temporaryUserSessions.credentialDigest, credentialDigest),
    gt(temporaryUserSessions.expiresAt, now),
    isNull(temporaryUserSessions.claimedAt),
    eq(users.isTemporary, true),
    isNull(users.disabledAt)
  )
  if (access) {
    const audit = access.audit
      ? grantAuditCte(database, access.audit, {
          from: sql`${temporaryUserSessions}
            inner join ${users} on ${temporaryUserSessions.userId} = ${users.id}
            inner join ${workspaceMemberships} on ${membershipOf(access.workspaceId)}
            inner join ${workspaces} on ${workspaces.id} = ${workspaceMemberships.workspaceId}`,
          where: live,
        })
      : undefined
    const eventsWaiting =
      access.afterSequence === undefined
        ? undefined
        : workspaceEventsWaiting(database, access.workspaceId, access.afterSequence)
    const [row] = await (audit ? database.with(audit) : database)
      .select({
        ...accessColumns,
        audited: audit ? grantAudited : sql<boolean>`false`,
        principalId: users.id,
        ...(eventsWaiting ? { eventsWaiting } : {}),
      })
      .from(temporaryUserSessions)
      .innerJoin(users, eq(temporaryUserSessions.userId, users.id))
      .leftJoin(workspaceMemberships, membershipOf(access.workspaceId))
      .leftJoin(workspaces, liveWorkspaceOfMembership)
      .where(live)
      .limit(1)
    if (!row) return null
    const read = membershipAndScopeFromJoinedRow(
      row,
      row.audited ? access.audit?.permission : undefined
    )
    access.onRead(
      row.principalId,
      eventsWaiting === undefined
        ? read
        : Object.freeze({
            ...read,
            eventsWaiting:
              read.membership !== null &&
              (row as Readonly<{ eventsWaiting?: boolean }>).eventsWaiting === true,
          })
    )
    return Object.freeze({ kind: 'user' as const, userId: row.principalId })
  }
  const [match] = await database
    .select({ userId: users.id })
    .from(temporaryUserSessions)
    .innerJoin(users, eq(temporaryUserSessions.userId, users.id))
    .where(live)
    .limit(1)

  return match ? Object.freeze({ kind: 'user' as const, userId: match.userId }) : null
}

/**
 * Lock the temporary user behind a credential for claiming. The person's own writes may be under way
 * and name the user as their author, so the lock leaves that reference free: held against it, the
 * claim and the write each wait for the other. Returns null when `targetUserId`
 * already claimed it, and refuses a session that is expired, unknown or claimed by someone else.
 */
async function lockClaimableTemporaryUser(
  transaction: AgentHqTransaction,
  credentialDigest: string,
  targetUserId: string | undefined
): Promise<string | null> {
  const [temporarySession] = await transaction
    .select({
      claimedAt: temporaryUserSessions.claimedAt,
      claimedByUserId: temporaryUserSessions.claimedByUserId,
      userId: temporaryUserSessions.userId,
    })
    .from(temporaryUserSessions)
    .where(
      and(
        eq(temporaryUserSessions.credentialDigest, credentialDigest),
        gt(temporaryUserSessions.expiresAt, new Date())
      )
    )
    .limit(1)
    .for('update')
  if (!temporarySession) throw new Error('Temporary workspace unavailable')
  if (temporarySession.claimedAt) {
    if (targetUserId && targetUserId === temporarySession.claimedByUserId) return null
    throw new Error('Temporary workspace unavailable')
  }

  const [temporary] = await transaction
    .select({ userId: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, temporarySession.userId),
        eq(users.isTemporary, true),
        isNull(users.disabledAt)
      )
    )
    .limit(1)
    .for('no key update')
  if (!temporary) throw new Error('Temporary workspace unavailable')
  return temporary.userId
}

/**
 * Give the account the guest's place in the claimed workspaces: the conversations and projects that
 * list the guest, its group standing, mentions and read marks. Without this a private conversation
 * keeps only the retired guest as its participant, and nobody can open it again. Where the account
 * already has its own row, that row stands. A conversation whose guest was quarantined stays denied.
 */
async function moveConversationStanding(
  transaction: AgentHqTransaction,
  temporaryUserId: string,
  targetUserId: string,
  workspaceIds: readonly string[]
): Promise<void> {
  if (!workspaceIds.length) return
  // Each table with the columns that, with the user, name one row; null where users may repeat.
  const standing = [
    { table: channelParticipants, key: 'channel_id', channel: true },
    { table: projectMembers, key: 'project_id', channel: false },
    { table: channelReadStates, key: 'channel_id', channel: true },
    { table: threadReadStates, key: 'thread_root_message_id', channel: true },
    { table: messageMentions, key: 'message_id', channel: false },
    { table: groupAdmissions, key: 'channel_id', channel: true },
    { table: groupAudienceGrants, key: null, channel: true },
    { table: groupSharingGrants, key: null, channel: true },
  ] as const
  for (const { table, key, channel } of standing) {
    const keyColumn = key ? sql.identifier(key) : null
    await transaction.execute(sql`
      update ${table} as moved
      set user_id = ${targetUserId}, updated_at = now()
      where moved.user_id = ${temporaryUserId}
        and moved.workspace_id in (${sql.join(
          workspaceIds.map((id) => sql`${id}::uuid`),
          sql`, `
        )})
        ${
          keyColumn
            ? sql`and not exists (
                select 1 from ${table} as kept
                where kept.${keyColumn} = moved.${keyColumn} and kept.user_id = ${targetUserId}
              )`
            : sql``
        }
        ${
          channel
            ? sql`and not exists (
                select 1 from ${legacyAudienceQuarantine} as denied
                where denied.workspace_id = moved.workspace_id
                  and denied.channel_id = moved.channel_id
                  and denied.principal_kind = 'user'
                  and denied.principal_id = moved.user_id
              )`
            : sql``
        }
    `)
  }
}

/**
 * Give the account what the guest wrote and started: messages, the turns they ask for, and what the
 * agents remember about the person. A turn is checked against its author and its audience, so both
 * must name the account, or a running turn's answer is refused and its conversation cannot read its
 * latest turn. A conversation whose guest was quarantined stays as it was.
 */
async function moveAuthoredWork(
  transaction: AgentHqTransaction,
  temporaryUserId: string,
  targetUserId: string,
  workspaceIds: readonly string[]
): Promise<void> {
  if (!workspaceIds.length) return
  const inWorkspaces = sql`moved.workspace_id in (${sql.join(
    workspaceIds.map((id) => sql`${id}::uuid`),
    sql`, `
  )})`
  const notDenied = sql`not exists (
    select 1 from ${legacyAudienceQuarantine} as denied
    where denied.workspace_id = moved.workspace_id
      and denied.channel_id = moved.channel_id
      and denied.principal_kind = 'user'
      and denied.principal_id = ${temporaryUserId}
  )`
  for (const { table, author } of [
    { table: messages, author: 'sender_user_id' },
    { table: leadTurnIntents, author: 'actor_user_id' },
    { table: addressedAgentTurns, author: 'addresser_user_id' },
    { table: groupAddressRequests, author: 'actor_user_id' },
  ] as const)
    await transaction.execute(sql`
      update ${table} as moved
      set ${sql.identifier(author)} = ${targetUserId}
      where moved.${sql.identifier(author)} = ${temporaryUserId}
        and ${inWorkspaces} and ${notDenied}
    `)
  // The audience is kept sorted by code unit, and names the account once. Where the account already
  // took part, the guest's own row stays in the conversation, so that audience is still true.
  const guestRef = `user:${temporaryUserId}`
  const accountRef = `user:${targetUserId}`
  await transaction.execute(sql`
    update ${leadTurnIntents} as moved
    set audience = (
      select jsonb_agg(member.ref order by member.ref collate "C")
      from (
        select case when value = ${guestRef} then ${accountRef}::text else value end as ref
        from jsonb_array_elements_text(moved.audience)
      ) as member
    )
    where moved.audience @> jsonb_build_array(${guestRef}::text)
      and not moved.audience @> jsonb_build_array(${accountRef}::text)
      and ${inWorkspaces} and ${notDenied}
  `)
  // A check the person scheduled runs without asking only while its id is theirs.
  await transaction.execute(sql`
    update ${tasks} as moved
    set follow_ups = (
      select jsonb_agg(
        case when entry.value ->> 'scheduledByUserId' = ${temporaryUserId}
          then entry.value || jsonb_build_object('scheduledByUserId', ${targetUserId}::text)
          else entry.value end
        order by entry.position
      )
      from jsonb_array_elements(moved.follow_ups) with ordinality as entry (value, position)
    )
    where moved.follow_ups @> jsonb_build_array(
        jsonb_build_object('scheduledByUserId', ${temporaryUserId}::text)
      )
      and ${inWorkspaces}
  `)
  await transaction.execute(sql`
    update ${agentMemory} as moved
    set owner_user_id = ${targetUserId}
    where moved.owner_user_id = ${temporaryUserId}
      and ${inWorkspaces}
      and not exists (
        select 1 from ${agentMemory} as kept
        where kept.agent_id = moved.agent_id
          and kept.proposal_key = moved.proposal_key
          and kept.owner_user_id = ${targetUserId}
      )
  `)
}

/** Move everything a temporary user owns or belongs to into an existing account, then retire it. */
async function mergeTemporaryUser(
  transaction: AgentHqTransaction,
  temporaryUserId: string,
  targetUserId: string
): Promise<void> {
  let targetHasPersonal = Boolean(await personalWorkspaceInTransaction(transaction, targetUserId))
  await personalWorkspaceInTransaction(transaction, temporaryUserId)
  const now = new Date()
  // A claimed guest's explicit deletions remain deleted after sign-in.
  await transaction
    .update(workspaceDeletions)
    .set({ ownerUserId: targetUserId })
    .where(eq(workspaceDeletions.ownerUserId, temporaryUserId))
  const memberships = await transaction
    .select({ role: workspaceMemberships.role, workspaceId: workspaceMemberships.workspaceId })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.userId, temporaryUserId))
    .orderBy(asc(workspaceMemberships.sortOrder), asc(workspaceMemberships.createdAt))
  // Claimed workspaces join the end of the account's own list, keeping the
  // guest order among themselves.
  const [lastPosition] = await transaction
    .select({ value: max(workspaceMemberships.sortOrder) })
    .from(workspaceMemberships)
    .where(eq(workspaceMemberships.userId, targetUserId))
  let nextSortOrder =
    lastPosition?.value === null || lastPosition?.value === undefined ? 0 : lastPosition.value + 1
  const rolePriority = { member: 1, admin: 2, owner: 3 } as const

  for (const membership of memberships) {
    const [workspace] = await transaction
      .select({ ownerUserId: workspaces.ownerUserId, isPersonal: workspaces.isPersonal })
      .from(workspaces)
      .where(eq(workspaces.id, membership.workspaceId))
      .limit(1)
    const transferredRole = workspace?.ownerUserId === temporaryUserId ? 'owner' : membership.role
    const [targetMembership] = await transaction
      .select({ id: workspaceMemberships.id, role: workspaceMemberships.role })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, membership.workspaceId),
          eq(workspaceMemberships.userId, targetUserId)
        )
      )
      .limit(1)

    if (!targetMembership) {
      await transaction.insert(workspaceMemberships).values({
        role: transferredRole,
        sortOrder: nextSortOrder,
        userId: targetUserId,
        workspaceId: membership.workspaceId,
      })
      nextSortOrder += 1
    } else if (rolePriority[transferredRole] > rolePriority[targetMembership.role]) {
      await transaction
        .update(workspaceMemberships)
        .set({ role: transferredRole, updatedAt: now })
        .where(eq(workspaceMemberships.id, targetMembership.id))
    }

    if (workspace?.ownerUserId === temporaryUserId) {
      await transaction
        .update(workspaces)
        .set({
          isPersonal: workspace.isPersonal && !targetHasPersonal,
          idempotencyKey: `claimed:${membership.workspaceId}`,
          ownerUserId: targetUserId,
          updatedAt: now,
        })
        .where(eq(workspaces.id, membership.workspaceId))
      if (workspace.isPersonal) targetHasPersonal = true
    }
    await transaction
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, membership.workspaceId),
          eq(workspaceMemberships.userId, temporaryUserId)
        )
      )
  }
  const claimedWorkspaceIds = memberships.map(({ workspaceId }) => workspaceId)
  await moveConversationStanding(transaction, temporaryUserId, targetUserId, claimedWorkspaceIds)
  await moveAuthoredWork(transaction, temporaryUserId, targetUserId, claimedWorkspaceIds)

  await transaction
    .update(temporaryUserSessions)
    .set({ claimedAt: now, claimedByUserId: targetUserId, updatedAt: now })
    .where(eq(temporaryUserSessions.userId, temporaryUserId))
  await transaction
    .update(users)
    .set({ disabledAt: now, updatedAt: now })
    .where(eq(users.id, temporaryUserId))
}

export async function claimTemporaryUserSession(
  database: AgentHqDatabase,
  input: Readonly<{
    credentialDigest: string
    identity: AuthIdentityKey
    profile?: Readonly<{ displayName?: string }>
  }>
): Promise<UserPrincipalRef> {
  return database.transaction(async (transaction) => {
    await transaction.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`${input.identity.provider}:${input.identity.subject}`}))`
    )
    const [existingIdentity] = await transaction
      .select({ userId: authIdentities.userId })
      .from(authIdentities)
      .innerJoin(users, eq(authIdentities.userId, users.id))
      .where(
        and(
          eq(authIdentities.provider, input.identity.provider),
          eq(authIdentities.subject, input.identity.subject),
          isNull(authIdentities.revokedAt),
          isNull(users.disabledAt)
        )
      )
      .limit(1)

    if (existingIdentity) {
      await transaction
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, existingIdentity.userId))
        .for('no key update')
    }

    const temporaryUserId = await lockClaimableTemporaryUser(
      transaction,
      input.credentialDigest,
      existingIdentity?.userId
    )
    if (existingIdentity) {
      if (temporaryUserId)
        await mergeTemporaryUser(transaction, temporaryUserId, existingIdentity.userId)
      return Object.freeze({ kind: 'user' as const, userId: existingIdentity.userId })
    }
    if (!temporaryUserId) throw new Error('Temporary workspace unavailable')

    const now = new Date()
    await transaction.insert(authIdentities).values({
      provider: input.identity.provider,
      subject: input.identity.subject,
      userId: temporaryUserId,
    })
    await transaction
      .update(users)
      .set({ displayName: input.profile?.displayName, isTemporary: false, updatedAt: now })
      .where(eq(users.id, temporaryUserId))
    await transaction
      .update(temporaryUserSessions)
      .set({ claimedAt: now, claimedByUserId: temporaryUserId, updatedAt: now })
      .where(eq(temporaryUserSessions.userId, temporaryUserId))
    return Object.freeze({ kind: 'user' as const, userId: temporaryUserId })
  })
}

export async function claimTemporaryUserSessionForUser(
  database: AgentHqDatabase,
  input: Readonly<{ credentialDigest: string; target: UserPrincipalRef }>
): Promise<UserPrincipalRef> {
  return database.transaction(async (transaction) => {
    const [target] = await transaction
      .select({ userId: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, input.target.userId),
          eq(users.isTemporary, false),
          isNull(users.disabledAt)
        )
      )
      .limit(1)
      .for('no key update')
    if (!target) throw new Error('Target user unavailable')

    const temporaryUserId = await lockClaimableTemporaryUser(
      transaction,
      input.credentialDigest,
      target.userId
    )
    if (temporaryUserId) await mergeTemporaryUser(transaction, temporaryUserId, target.userId)
    return Object.freeze({ kind: 'user' as const, userId: target.userId })
  })
}

/**
 * The active users an auth identity maps to (at most two, so a caller can
 * refuse an ambiguous mapping). `options.onNamed` receives each matched user
 * that already stores a display name, read in the same query, so a caller can
 * skip a display-name backfill without another round trip.
 */
export async function findUserPrincipalsByAuthIdentity(
  database: AgentHqDatabase,
  identity: AuthIdentityKey,
  options: Readonly<{
    access?: PrincipalWorkspaceAccess
    onNamed?: (userId: string) => void
  }> = {}
): Promise<UserPrincipalRef[]> {
  const live = and(
    eq(authIdentities.provider, identity.provider),
    eq(authIdentities.subject, identity.subject),
    isNull(authIdentities.revokedAt),
    isNull(users.disabledAt)
  )
  const { access } = options
  if (access) {
    // (provider, subject) and (workspace_id, user_id) are unique: at most one row comes back, so
    // the audit record can only be the one user's this returns.
    const audit = access.audit
      ? grantAuditCte(database, access.audit, {
          from: sql`${authIdentities}
            inner join ${users} on ${authIdentities.userId} = ${users.id}
            inner join ${workspaceMemberships} on ${membershipOf(access.workspaceId)}
            inner join ${workspaces} on ${workspaces.id} = ${workspaceMemberships.workspaceId}`,
          where: live,
        })
      : undefined
    const eventsWaiting =
      access.afterSequence === undefined
        ? undefined
        : workspaceEventsWaiting(database, access.workspaceId, access.afterSequence)
    const rows = await (audit ? database.with(audit) : database)
      .select({
        ...accessColumns,
        audited: audit ? grantAudited : sql<boolean>`false`,
        displayName: users.displayName,
        principalId: users.id,
        ...(eventsWaiting ? { eventsWaiting } : {}),
      })
      .from(authIdentities)
      .innerJoin(users, eq(authIdentities.userId, users.id))
      .leftJoin(workspaceMemberships, membershipOf(access.workspaceId))
      .leftJoin(workspaces, liveWorkspaceOfMembership)
      .where(live)
      .limit(2)
    return rows.map((row) => {
      if (row.displayName) options.onNamed?.(row.principalId)
      const read = membershipAndScopeFromJoinedRow(
        row,
        row.audited ? access.audit?.permission : undefined
      )
      access.onRead(
        row.principalId,
        eventsWaiting === undefined
          ? read
          : Object.freeze({
              ...read,
              eventsWaiting:
                read.membership !== null &&
                (row as Readonly<{ eventsWaiting?: boolean }>).eventsWaiting === true,
            })
      )
      return Object.freeze({ kind: 'user' as const, userId: row.principalId })
    })
  }
  const matches = await database
    .select({ displayName: users.displayName, userId: users.id })
    .from(authIdentities)
    .innerJoin(users, eq(authIdentities.userId, users.id))
    .where(live)
    .limit(2)

  return matches.map(({ displayName, userId }) => {
    if (displayName) options.onNamed?.(userId)
    return Object.freeze({ kind: 'user' as const, userId })
  })
}

export async function revokeAuthIdentity(
  database: AgentHqDatabase,
  identity: AuthIdentityKey
): Promise<boolean> {
  const revoked = await database
    .update(authIdentities)
    .set({ revokedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(authIdentities.provider, identity.provider),
        eq(authIdentities.subject, identity.subject),
        isNull(authIdentities.revokedAt)
      )
    )
    .returning({ id: authIdentities.id })
  return revoked.length === 1
}

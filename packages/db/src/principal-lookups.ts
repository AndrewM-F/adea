import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import {
  membershipAndScopeFromJoinedRow,
  type WorkspaceMembershipAndScope,
} from './control-plane-identifiers'
import { workspaceEventsWaiting } from './event-log'
import type { AuthIdentityKey } from './identity'
import {
  authIdentities,
  temporaryUserSessions,
  users,
  workspaceMemberships,
  workspaces,
} from './schema'
import { grantAuditCte, grantAudited, type WorkspaceGrantAudit } from './workspace-grant-audit'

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

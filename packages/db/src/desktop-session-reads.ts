import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase } from './connection'
import {
  membershipAndScopeFromRow,
  type WorkspaceMembershipAndScope,
} from './control-plane-identifiers'
import {
  liveDesktopSessionCondition,
  sessionFromRow,
  type DesktopSessionLookup,
  type StoredDesktopSession,
} from './desktop-auth'
import { desktopSessions, users, workspaceMemberships, workspaces } from './schema'
import { statementParameters } from './statement-parameters'
import { rosterFromRows, type WorkspaceRosterRead } from './workspace-invitations'

/**
 * A desktop session read that also returned a route's data for the session's user (adea#292).
 * `session` is exactly what {@link resolveDesktopSessionRecord} returns for the same lookup. `data`
 * is meaningful only when `session` is not null; with no live session it is the empty answer and
 * the caller must not use it.
 */
export type DesktopSessionWith<T> = Readonly<{ data: T; session: StoredDesktopSession | null }>

/**
 * The desktop session and, for its user, the membership and Control Plane scope that
 * {@link findWorkspaceMembershipAndScope} reads, in one statement.
 *
 * The session is filtered by {@link liveDesktopSessionCondition}, the condition the session lookup
 * itself uses, so no row comes back for a session that lookup refuses. The membership and its live
 * workspace are left joined on the session's own user id, so a live session without a membership is
 * still one row (with no membership) and a membership is never read for any other user.
 * `workspace_memberships` is unique on (workspace_id, user_id), so the joins add no rows.
 */
export async function resolveDesktopSessionWithMembershipAndScope(
  database: AgentHqDatabase,
  lookup: DesktopSessionLookup,
  workspaceId: string
): Promise<DesktopSessionWith<WorkspaceMembershipAndScope>> {
  const typed = statementParameters(database)
  const [row] = await database
    .select({
      session: desktopSessions,
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
      deletionRequestedAt: workspaces.deletionRequestedAt,
      liveWorkspaceId: workspaces.id,
      role: workspaceMemberships.role,
      userId: workspaceMemberships.userId,
      workspaceId: workspaceMemberships.workspaceId,
    })
    .from(desktopSessions)
    .innerJoin(users, eq(desktopSessions.userId, users.id))
    .leftJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, typed.uuid(workspaceId)),
        eq(workspaceMemberships.userId, desktopSessions.userId)
      )
    )
    .leftJoin(
      workspaces,
      and(eq(workspaces.id, workspaceMemberships.workspaceId), isNull(workspaces.deletedAt))
    )
    .where(liveDesktopSessionCondition(database, lookup))
    .limit(1)
  if (!row) return Object.freeze({ data: membershipAndScopeFromRow(undefined), session: null })
  const { session, liveWorkspaceId, role, userId, workspaceId: memberWorkspaceId } = row
  // A membership counts only with its workspace live, as the inner join in the separate read.
  const membershipRow =
    liveWorkspaceId !== null && role !== null && userId !== null && memberWorkspaceId !== null
      ? {
          controlPlaneWorkspaceId: row.controlPlaneWorkspaceId as string,
          deletionRequestedAt: row.deletionRequestedAt,
          role,
          userId,
          workspaceId: memberWorkspaceId,
        }
      : undefined
  return Object.freeze({
    data: membershipAndScopeFromRow(membershipRow),
    session: sessionFromRow(session),
  })
}

/**
 * The desktop session and, for its user, the roster that {@link readWorkspaceRosterForMember}
 * reads, in one statement.
 *
 * The session is filtered by {@link liveDesktopSessionCondition}, as the session lookup is. The
 * session user's own membership is left joined first, and the roster only when that membership
 * exists, exactly as the separate read's `exists` gate; each member then joins its user and the live
 * workspace. A live session with no roster is one row with no member, so the session still resolves.
 */
export async function resolveDesktopSessionWithRoster(
  database: AgentHqDatabase,
  lookup: DesktopSessionLookup,
  workspaceId: string
): Promise<DesktopSessionWith<WorkspaceRosterRead>> {
  const typed = statementParameters(database)
  const own = alias(workspaceMemberships, 'own_membership')
  const member = alias(workspaceMemberships, 'member')
  const memberUser = alias(users, 'member_user')
  const rows = await database
    .select({
      session: desktopSessions,
      deletionRequestedAt: workspaces.deletionRequestedAt,
      displayName: memberUser.displayName,
      liveWorkspaceId: workspaces.id,
      memberUserId: memberUser.id,
      role: member.role,
      userId: member.userId,
    })
    .from(desktopSessions)
    .innerJoin(users, eq(desktopSessions.userId, users.id))
    .leftJoin(
      own,
      and(eq(own.workspaceId, typed.uuid(workspaceId)), eq(own.userId, desktopSessions.userId))
    )
    .leftJoin(member, and(eq(member.workspaceId, typed.uuid(workspaceId)), isNotNull(own.id)))
    .leftJoin(memberUser, eq(memberUser.id, member.userId))
    .leftJoin(workspaces, and(eq(workspaces.id, member.workspaceId), isNull(workspaces.deletedAt)))
    .where(liveDesktopSessionCondition(database, lookup))
    .orderBy(asc(member.createdAt), asc(member.userId))
  const [first] = rows
  if (!first) {
    return Object.freeze({
      data: Object.freeze({ membership: null, members: Object.freeze([]) }),
      session: null,
    })
  }
  const session = sessionFromRow(first.session)
  const members = rows.flatMap(
    ({ deletionRequestedAt, displayName, liveWorkspaceId, memberUserId, role, userId }) =>
      // The separate read inner joins the member's user and the live workspace.
      liveWorkspaceId !== null && memberUserId !== null && role !== null && userId !== null
        ? [{ deletionRequestedAt, displayName, role, userId }]
        : []
  )
  return Object.freeze({
    data: rosterFromRows(members, workspaceId, { kind: 'user', userId: session.userId }),
    session,
  })
}

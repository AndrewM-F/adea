import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import type { AgentHqDatabase } from './connection'
import {
  membershipAndScopeFromJoinedRow,
  membershipAndScopeFromRow,
  type WorkspaceMembershipAndScope,
} from './control-plane-identifiers'
import {
  liveDesktopSessionCondition,
  sessionFromRow,
  type DesktopSessionLookup,
  type StoredDesktopSession,
} from './desktop-auth'
import { workspaceEventsWaiting } from './event-log'
import { desktopSessions, users, workspaceMemberships, workspaces } from './schema'
import { personName } from './user-profiles'
import { statementParameters } from './statement-parameters'
import { grantAuditCte, grantAudited, type WorkspaceGrantAudit } from './workspace-grant-audit'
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
  workspaceId: string,
  /** Records the grant of this permission in the same statement (`workspace-grant-audit.ts`). */
  audit?: WorkspaceGrantAudit
): Promise<DesktopSessionWith<WorkspaceMembershipAndScope>> {
  const { data, session } = await readSessionMembershipAndEvents(database, lookup, workspaceId, {
    audit,
  })
  const { eventsWaiting: _, ...access } = data
  return Object.freeze({ data: Object.freeze(access), session })
}

/**
 * The same read, and whether the workspace's event log holds anything after `afterSequence`: an open
 * event stream checks its subscriber and looks for news in one statement instead of three.
 */
export async function resolveDesktopSessionWithMembershipAndEvents(
  database: AgentHqDatabase,
  lookup: DesktopSessionLookup,
  workspaceId: string,
  afterSequence: number
): Promise<DesktopSessionWith<WorkspaceMembershipAndScope & Readonly<{ eventsWaiting: boolean }>>> {
  return readSessionMembershipAndEvents(database, lookup, workspaceId, { afterSequence })
}

async function readSessionMembershipAndEvents(
  database: AgentHqDatabase,
  lookup: DesktopSessionLookup,
  workspaceId: string,
  { afterSequence, audit }: Readonly<{ afterSequence?: number; audit?: WorkspaceGrantAudit }>
): Promise<DesktopSessionWith<WorkspaceMembershipAndScope & Readonly<{ eventsWaiting: boolean }>>> {
  const typed = statementParameters(database)
  const live = liveDesktopSessionCondition(database, lookup)
  const auditCte = audit
    ? grantAuditCte(database, audit, {
        from: sql`${desktopSessions}
          inner join ${users} on ${desktopSessions.userId} = ${users.id}
          inner join ${workspaceMemberships}
            on ${workspaceMemberships.workspaceId} = ${typed.uuid(workspaceId)}
            and ${workspaceMemberships.userId} = ${desktopSessions.userId}
          inner join ${workspaces} on ${workspaces.id} = ${workspaceMemberships.workspaceId}`,
        where: and(
          live,
          audit.allowedEmails ? inArray(desktopSessions.email, [...audit.allowedEmails]) : undefined
        ),
      })
    : undefined
  const [row] = await (auditCte ? database.with(auditCte) : database)
    .select({
      audited: auditCte ? grantAudited : sql<boolean>`false`,
      session: desktopSessions,
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
      deletionRequestedAt: workspaces.deletionRequestedAt,
      liveWorkspaceId: workspaces.id,
      role: workspaceMemberships.role,
      userId: workspaceMemberships.userId,
      workspaceId: workspaceMemberships.workspaceId,
      eventsWaiting:
        afterSequence === undefined
          ? sql<boolean>`false`
          : workspaceEventsWaiting(database, workspaceId, afterSequence),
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
    .where(live)
    .limit(1)
  if (!row)
    return Object.freeze({
      data: Object.freeze({ ...membershipAndScopeFromRow(undefined), eventsWaiting: false }),
      session: null,
    })
  return Object.freeze({
    data: Object.freeze({
      ...membershipAndScopeFromJoinedRow(row, row.audited ? audit?.permission : undefined),
      eventsWaiting: row.eventsWaiting,
    }),
    session: sessionFromRow(row.session),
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
      displayName: personName(memberUser),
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

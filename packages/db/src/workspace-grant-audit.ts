import { workspaceRolePermissions } from '@adea-ai/auth/authorization'
import type { WorkspacePermission } from '@adea-ai/types'
import { and, inArray, isNull, type SQL, sql } from 'drizzle-orm'

import type { AgentHqDatabase } from './connection'
import { authorizationAuditRecords, workspaceMemberships, workspaces } from './schema'
import type { WorkspaceRole } from './workspaces'

/** The permission a request asks for next, whose grant is recorded by the statement that reads it. */
export type WorkspaceGrantAudit = Readonly<{
  permission: WorkspacePermission
  /**
   * The account allowlist, when one is configured. The grant is recorded here only for a session
   * whose email is on it exactly as listed; any other spelling is left to the caller's own check
   * and its own audit record.
   */
  allowedEmails?: readonly string[] | null
}>

const roles = Object.keys(workspaceRolePermissions) as WorkspaceRole[]

/**
 * A CTE that writes the audit record of an allowed workspace permission in the statement that reads
 * the membership it was allowed from, instead of in a statement of its own.
 *
 * It writes only what `authorizeWorkspaceAction` allows: a live workspace with no deletion pending,
 * and a role that holds the permission. `source` is the `from` and `where` of the caller's own read
 * (both tables joined, the session's conditions included), so it can never record a grant for a
 * session that read refuses. Refusals, and grants on a workspace being deleted, are not written
 * here: the caller records them itself, as it records every decision this did not.
 */
export function grantAuditCte(
  database: AgentHqDatabase,
  audit: WorkspaceGrantAudit,
  source: Readonly<{ from: SQL; where: SQL | undefined }>
) {
  const granting = roles.filter((role) =>
    (workspaceRolePermissions[role] as readonly WorkspacePermission[]).includes(audit.permission)
  )
  const allowed = and(
    source.where,
    isNull(workspaces.deletedAt),
    isNull(workspaces.deletionRequestedAt),
    granting.length > 0 ? inArray(workspaceMemberships.role, granting) : sql`false`
  )
  return database.$with('grant_audit', { id: sql<string>`id`.as('id') }).as(sql`
    insert into ${authorizationAuditRecords}
      (workspace_id, principal_kind, principal_id, permission, decision, reason)
    select ${workspaceMemberships.workspaceId}, 'user', ${workspaceMemberships.userId}::text,
      ${audit.permission}::text, 'allowed', 'permission_granted'
    from ${source.from}
    where ${allowed}
    returning id`)
}

/** Whether {@link grantAuditCte} wrote its record, as a column of the statement that carries it. */
export const grantAudited = sql<boolean>`exists (select 1 from grant_audit)`

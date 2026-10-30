import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import { and, eq, isNull } from 'drizzle-orm'
import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { isControlPlaneIdentifier } from './control-plane-identifiers'
import { resolveProjectAccessScopes } from './project-access'
import { projects, workspaceMemberships, workspaces } from './schema'

/** The current facts behind one Control Plane execution-scope check. Never an execution permit. */
export type CurrentExecutionScopeGrant = Readonly<{
  principalActive: boolean
  grantActive: boolean
  /** The Control Plane workspace that owns the requested project, when one was requested. */
  projectWorkspaceId?: string
}>

/**
 * Reads the current grant for one caller in one Control Plane scope. The caller is either an Adea
 * user, checked for current membership and `runtime.invoke`, or the authenticated Control Plane
 * service itself (`callerUserId: null`), which holds no user grant and is only vouched for in a
 * live workspace. Returns null when the workspace or project is not a live Adea scope, so no
 * answer is ever given about an archived, deleted or unknown scope.
 */
export async function readCurrentExecutionScopeGrant(
  database: AgentHqDatabase | AgentHqTransaction,
  input: Readonly<{
    controlPlaneWorkspaceId: string
    controlPlaneProjectId?: string
    callerUserId: string | null
  }>
): Promise<CurrentExecutionScopeGrant | null> {
  if (!isControlPlaneIdentifier('wsp', input.controlPlaneWorkspaceId)) return null
  if (
    input.controlPlaneProjectId !== undefined &&
    !isControlPlaneIdentifier('prj', input.controlPlaneProjectId)
  )
    return null
  const [workspace] = await database
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.controlPlaneWorkspaceId, input.controlPlaneWorkspaceId),
        isNull(workspaces.deletedAt),
        isNull(workspaces.deletionRequestedAt)
      )
    )
    .limit(1)
  if (!workspace) return null
  let project: { id: string; lifecycleState: string } | undefined
  if (input.controlPlaneProjectId !== undefined) {
    ;[project] = await database
      .select({ id: projects.id, lifecycleState: projects.lifecycleState })
      .from(projects)
      .where(
        and(
          eq(projects.controlPlaneProjectId, input.controlPlaneProjectId),
          eq(projects.workspaceId, workspace.id),
          isNull(projects.deletedAt)
        )
      )
      .limit(1)
    if (!project) return null
  }
  const projectFacts = project ? { projectWorkspaceId: input.controlPlaneWorkspaceId } : {}
  const projectActive = !project || project.lifecycleState === 'active'
  if (input.callerUserId === null)
    return Object.freeze({ principalActive: true, grantActive: projectActive, ...projectFacts })
  const [member] = await database
    .select({ id: workspaceMemberships.id, role: workspaceMemberships.role })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspace.id),
        eq(workspaceMemberships.userId, input.callerUserId)
      )
    )
    .limit(1)
  if (!member) return Object.freeze({ principalActive: false, grantActive: false, ...projectFacts })
  const principal = { kind: 'user' as const, userId: input.callerUserId }
  const invoke = await authorizeWorkspaceAction(
    { permission: 'runtime.invoke', principal, workspaceId: workspace.id },
    { findMembership: async () => member }
  )
  let visible = true
  if (project) {
    const scope = (
      await resolveProjectAccessScopes(database, workspace.id, [input.callerUserId])
    ).get(input.callerUserId)
    visible = Boolean(scope && !scope.hiddenProjectIds.includes(project.id))
  }
  return Object.freeze({
    principalActive: true,
    grantActive: invoke.allowed && visible && projectActive,
    ...projectFacts,
  })
}

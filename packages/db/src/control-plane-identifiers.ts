import type { UserPrincipalRef, WorkspacePermission } from '@adea-ai/types'
import { and, eq, isNull } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { projects, workspaceMemberships, workspaces } from './schema'
import { statementParameters } from './statement-parameters'
import type { WorkspaceMembershipRecord } from './workspaces'

/**
 * Control Plane scope identifiers (ADR 0013). Adea mints one opaque, prefixed
 * ULID per workspace (`wsp_`) and project (`prj_`) — never derived from the
 * Adea UUID and never reused. Runtime nodes carry stable `rnr_` references.
 * Task and agent prefixes are reserved for when
 * executions are wired. The grammar is the Control Plane's own
 * (`packages/contracts/src/identifiers.ts` in that repository).
 */
export type ControlPlaneIdentifierPrefix = 'agt' | 'prj' | 'rnr' | 'tsk' | 'wsp'

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export const CONTROL_PLANE_IDENTIFIER_PATTERN = /^(wsp|prj|rnr|tsk|agt)_[0-9A-HJKMNP-TV-Z]{26}$/u

export function isControlPlaneIdentifier(
  prefix: ControlPlaneIdentifierPrefix,
  value: unknown
): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(`${prefix}_`) &&
    CONTROL_PLANE_IDENTIFIER_PATTERN.test(value)
  )
}

/**
 * Mints `<prefix>_<ULID>`: ten characters of the millisecond timestamp, then
 * sixteen characters (80 bits) from the platform CSPRNG. Works in Workers,
 * Bun and Node through `crypto.getRandomValues`.
 */
export function mintControlPlaneIdentifier(
  prefix: ControlPlaneIdentifierPrefix,
  now: number = Date.now()
): string {
  let time = Math.max(0, Math.floor(now))
  let timePart = ''
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD_ALPHABET[time % 32] + timePart
    time = Math.floor(time / 32)
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let randomPart = ''
  // Each random character takes the low five bits of its own byte: uniform
  // over the 32-symbol alphabet and 80 bits in total.
  for (const byte of bytes) randomPart += CROCKFORD_ALPHABET[byte & 31]
  return `${prefix}_${timePart}${randomPart}`
}

declare const controlPlaneIdBrand: unique symbol

/**
 * Control Plane identifiers are branded so that a `wsp_` or `prj_` value cannot be passed where an
 * Adea identifier (`@adea-ai/types` `WorkspaceId`, `ProjectId`) is expected, and the reverse. A
 * brand exists only at the type level: the stored and wire values stay plain strings, and each
 * brand is applied only where a value has passed {@link isControlPlaneIdentifier}.
 */
export type ControlPlaneWorkspaceId = string & {
  readonly [controlPlaneIdBrand]: 'ControlPlaneWorkspaceId'
}
export type ControlPlaneProjectId = string & {
  readonly [controlPlaneIdBrand]: 'ControlPlaneProjectId'
}

export type ControlPlaneScopeIds = Readonly<{
  /** The mapped `wsp_` identifier. */
  workspaceId: ControlPlaneWorkspaceId
  /** The mapped `prj_` identifier when a project was requested. */
  projectId?: ControlPlaneProjectId
}>

/**
 * The Control Plane scope mapped to a live Adea workspace (and optionally one
 * of its live projects). Returns null when either is absent or deleted, or
 * when the project belongs to another workspace. Callers authorize the Adea
 * workspace first; this only translates identifiers.
 */
export async function controlPlaneScopeIds(
  database: AgentHqDatabase | AgentHqTransaction,
  input: Readonly<{ workspaceId: string; projectId?: string }>
): Promise<ControlPlaneScopeIds | null> {
  const [workspace] = await database
    .select({ controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.id, input.workspaceId),
        isNull(workspaces.deletedAt),
        isNull(workspaces.deletionRequestedAt)
      )
    )
    .limit(1)
  if (!workspace || !isControlPlaneIdentifier('wsp', workspace.controlPlaneWorkspaceId)) return null
  const workspaceId = workspace.controlPlaneWorkspaceId as ControlPlaneWorkspaceId
  if (input.projectId === undefined) return Object.freeze({ workspaceId })
  const [project] = await database
    .select({ controlPlaneProjectId: projects.controlPlaneProjectId })
    .from(projects)
    .where(
      and(
        eq(projects.id, input.projectId),
        eq(projects.workspaceId, input.workspaceId),
        isNull(projects.deletedAt)
      )
    )
    .limit(1)
  if (!project || !isControlPlaneIdentifier('prj', project.controlPlaneProjectId)) return null
  return Object.freeze({
    projectId: project.controlPlaneProjectId as ControlPlaneProjectId,
    workspaceId,
  })
}

export type WorkspaceMembershipAndScope = Readonly<{
  /** What `findWorkspaceMembership` returns for the same principal and workspace. */
  membership: WorkspaceMembershipRecord | null
  /** What `controlPlaneScopeIds` returns for the workspace, or null when there is no membership. */
  scope: ControlPlaneScopeIds | null
  /** The permission whose grant this read already recorded (`workspace-grant-audit.ts`). */
  auditedGrant?: WorkspacePermission
}>

/**
 * The principal's membership and the workspace's Control Plane scope in one statement (adea#292).
 * The relay routes need both on every request, and they used to cost two reads of the same
 * `workspaces` row: the membership lookup joins it to check `deleted_at`, and the scope lookup read
 * it again for its `wsp_` identifier. The membership is the one `findWorkspaceMembership` returns
 * (archived workspaces excluded), and the scope is the one `controlPlaneScopeIds` returns for that
 * row (null once deletion is requested or when the identifier is malformed). The caller still
 * authorizes from the membership before it uses the scope; this only saves the second read. A
 * caller without a membership gets no scope, since it is refused before the scope is used.
 */
export async function findWorkspaceMembershipAndScope(
  database: AgentHqDatabase,
  workspaceId: string,
  principal: UserPrincipalRef
): Promise<WorkspaceMembershipAndScope> {
  const typed = statementParameters(database)
  const [row] = await database
    .select({
      role: workspaceMemberships.role,
      deletionRequestedAt: workspaces.deletionRequestedAt,
      controlPlaneWorkspaceId: workspaces.controlPlaneWorkspaceId,
      userId: workspaceMemberships.userId,
      workspaceId: workspaceMemberships.workspaceId,
    })
    .from(workspaceMemberships)
    .innerJoin(workspaces, eq(workspaceMemberships.workspaceId, workspaces.id))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, typed.uuid(workspaceId)),
        eq(workspaceMemberships.userId, typed.uuid(principal.userId)),
        isNull(workspaces.deletedAt)
      )
    )
    .limit(1)
  return membershipAndScopeFromRow(row)
}

/**
 * The membership and scope of the asking principal from its membership row joined with its live
 * workspace, or neither without one. Shared by {@link findWorkspaceMembershipAndScope} and the
 * desktop read that fetches the same row with the session (adea#292).
 */
export function membershipAndScopeFromRow(
  row:
    | Readonly<{
        controlPlaneWorkspaceId: string
        deletionRequestedAt: Date | null
        role: WorkspaceMembershipRecord['role']
        userId: string
        workspaceId: string
      }>
    | undefined,
  auditedGrant?: WorkspacePermission
): WorkspaceMembershipAndScope {
  if (!row) return Object.freeze({ membership: null, scope: null })
  const { deletionRequestedAt, controlPlaneWorkspaceId, ...record } = row
  return Object.freeze({
    membership: Object.freeze({
      ...record,
      ...(deletionRequestedAt ? { deletionPending: true } : {}),
    }),
    scope:
      !deletionRequestedAt && isControlPlaneIdentifier('wsp', controlPlaneWorkspaceId)
        ? Object.freeze({ workspaceId: controlPlaneWorkspaceId as ControlPlaneWorkspaceId })
        : null,
    ...(auditedGrant ? { auditedGrant } : {}),
  })
}

/**
 * The same, from a statement that left joins the membership and its live workspace: a membership
 * counts only with its workspace live, as the inner join of the separate read has it.
 */
export function membershipAndScopeFromJoinedRow(
  row: Readonly<{
    controlPlaneWorkspaceId: string | null
    deletionRequestedAt: Date | null
    liveWorkspaceId: string | null
    role: WorkspaceMembershipRecord['role'] | null
    userId: string | null
    workspaceId: string | null
  }>,
  auditedGrant?: WorkspacePermission
): WorkspaceMembershipAndScope {
  const { controlPlaneWorkspaceId, deletionRequestedAt, liveWorkspaceId, role } = row
  const { userId, workspaceId } = row
  return membershipAndScopeFromRow(
    liveWorkspaceId !== null &&
      controlPlaneWorkspaceId !== null &&
      role !== null &&
      userId !== null &&
      workspaceId !== null
      ? { controlPlaneWorkspaceId, deletionRequestedAt, role, userId, workspaceId }
      : undefined,
    auditedGrant
  )
}

/** Reserve external ownership before a mutating service credential is issued.
 * The conditional workspace update serializes with deletion preparation. */
export async function markWorkspaceControlPlaneUsed(
  database: AgentHqDatabase,
  workspaceId: string
): Promise<void> {
  const rows = await database
    .update(workspaces)
    .set({ controlPlaneUsedAt: new Date() })
    .where(
      and(
        eq(workspaces.id, workspaceId),
        isNull(workspaces.deletedAt),
        isNull(workspaces.deletionRequestedAt)
      )
    )
    .returning({ id: workspaces.id })
  if (!rows.length) throw new Error('Workspace unavailable')
}

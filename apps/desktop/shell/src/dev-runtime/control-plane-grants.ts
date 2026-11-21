// Control Plane #5 F-03 / adea#250: the desktop's project grants, as the Local Control Plane
// reads them.
//
// The Control Plane runs as a separate process, so it reads grants from a snapshot file the
// desktop replaces atomically (`CONTROL_PLANE_PROJECT_GRANTS_FILE`, control-plane
// `docs/operations.md` "Project grants"):
//   { "schemaVersion": 1, "grants": [{ "projectId", "workspaceId", "root", "state" }] }
// The Control Plane refuses a runtime start without an active grant whose root contains the
// runtime's working directory by real path, and scopes its Local API by the grant's workspace.
//
// The snapshot is fail closed: a grant is written only when the desktop knows its Control Plane
// project id and its root bookmark still validates. Anything else is left out, and a project
// with no entry is refused.
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import type { ProjectGrantRecord } from './grants'
import { writeOwnerOnlyAtomic } from './host-store'
import type { RootBookmarkAuthority } from './roots'

/** The environment variable the Local Control Plane reads the snapshot path from. */
const CONTROL_PLANE_PROJECT_GRANTS_FILE_ENV = 'CONTROL_PLANE_PROJECT_GRANTS_FILE'

const CONTROL_PLANE_PROJECT_ID = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/
const CONTROL_PLANE_WORKSPACE_ID = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/

/** The Control Plane identifiers a desktop grant maps to. */
type ControlPlaneProjectIds = Readonly<{
  /** The Control Plane `prj_` id (`projects.control_plane_project_id`). */
  projectId: string
  /** The Control Plane `wsp_` id; without it the project's Local API requests are refused. */
  workspaceId?: string
}>

/** Maps a desktop grant to its Control Plane ids, or `undefined` when they are not known. */
export type ControlPlaneProjectIdResolver = (
  grant: ProjectGrantRecord
) => ControlPlaneProjectIds | undefined

export type ControlPlaneProjectGrant = Readonly<{
  projectId: string
  workspaceId?: string
  root: string
  state: 'active' | 'revoked'
}>

/** Where the desktop keeps the snapshot, beside its own grant store. */
export function controlPlaneProjectGrantsFile(dataDir: string): string {
  return join(dataDir, 'dev-runtime', 'grants', 'control-plane-project-grants.json')
}

/** The environment a Local Control Plane launch adds so it enforces the desktop's grants. */
export function controlPlaneProjectGrantsEnvironment(dataDir: string): Record<string, string> {
  return { [CONTROL_PLANE_PROJECT_GRANTS_FILE_ENV]: controlPlaneProjectGrantsFile(dataDir) }
}

/**
 * One entry per Control Plane project. An active desktop grant wins, because a revocation is
 * terminal only until the owner grants the project again, and the Control Plane lets a revoked
 * entry win over an active one. A project whose only grants are revoked is written as revoked.
 */
function projectControlPlaneGrants(input: {
  grants: ReadonlyArray<ProjectGrantRecord>
  roots: Pick<RootBookmarkAuthority, 'validate'>
  resolveIds: ControlPlaneProjectIdResolver
}): ControlPlaneProjectGrant[] {
  const byProject = new Map<string, ControlPlaneProjectGrant>()
  for (const grant of input.grants) {
    let ids: ControlPlaneProjectIds | undefined
    try {
      ids = input.resolveIds(grant)
    } catch {
      continue
    }
    if (!ids || !CONTROL_PLANE_PROJECT_ID.test(ids.projectId)) continue
    const workspaceId =
      ids.workspaceId !== undefined && CONTROL_PLANE_WORKSPACE_ID.test(ids.workspaceId)
        ? ids.workspaceId
        : undefined
    const existing = byProject.get(ids.projectId)
    if (existing?.state === 'active') continue
    if (grant.state === 'active') {
      let root: string
      try {
        // Revalidated now: a missing, replaced or symlinked root writes no active grant.
        root = input.roots.validate({
          scope: grant.scope,
          bookmarkId: grant.rootBookmarkId,
        }).canonicalRoot
      } catch {
        continue
      }
      byProject.set(ids.projectId, {
        projectId: ids.projectId,
        ...(workspaceId ? { workspaceId } : {}),
        root,
        state: 'active',
      })
      continue
    }
    if (existing) continue
    // A revoked entry needs no usable root; the Control Plane refuses it before reading one.
    byProject.set(ids.projectId, {
      projectId: ids.projectId,
      ...(workspaceId ? { workspaceId } : {}),
      root: '/',
      state: 'revoked',
    })
  }
  return [...byProject.values()].toSorted((a, b) => a.projectId.localeCompare(b.projectId))
}

/** Replaces the snapshot atomically, owner-only (0600 in a 0700 directory). */
function writeControlPlaneProjectGrants(
  file: string,
  grants: ReadonlyArray<ControlPlaneProjectGrant>
): void {
  writeOwnerOnlyAtomic(file, `${JSON.stringify({ schemaVersion: 1, grants }, null, 2)}\n`)
}

/**
 * Keeps the snapshot current: `sync` rewrites it from every desktop grant. Call it once at
 * startup and after every grant change. A failed write removes the previous snapshot before
 * the error reaches the caller: left in place, it could still name a grant the desktop has
 * since revoked, while a missing file holds no grant for the Control Plane, so a failure
 * fails closed. The caller surfaces the error.
 */
export function createControlPlaneGrantSync(input: {
  dataDir: string
  roots: Pick<RootBookmarkAuthority, 'validate'>
  resolveIds: ControlPlaneProjectIdResolver
  /** Replaces the snapshot writer (tests script a failing write). */
  write?: (file: string, grants: ReadonlyArray<ControlPlaneProjectGrant>) => void
}) {
  const file = controlPlaneProjectGrantsFile(input.dataDir)
  const write = input.write ?? writeControlPlaneProjectGrants
  return Object.freeze({
    file,
    sync(grants: ReadonlyArray<ProjectGrantRecord>): ControlPlaneProjectGrant[] {
      const projected = projectControlPlaneGrants({
        grants,
        roots: input.roots,
        resolveIds: input.resolveIds,
      })
      try {
        write(file, projected)
      } catch (error) {
        removeStaleSnapshot(file)
        throw error
      }
      return projected
    },
  })
}

/** Best effort: a snapshot that cannot be removed either is reported through the write error. */
function removeStaleSnapshot(file: string): void {
  try {
    rmSync(file, { force: true })
  } catch {
    // The write error the caller receives already reports the failed sync.
  }
}

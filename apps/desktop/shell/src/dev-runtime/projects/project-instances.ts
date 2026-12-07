// One project per machine and folder (adea#326): which project instance each project folder is.
//
// Before adea#326 a project could have folders on several machines (adea#316). Now every folder is
// its own project instance, bound to one host id and one canonical directory there. This store
// records the split, so an instance keeps its id for as long as its folder exists: the main
// folder's instance is the project id itself and any other folder's is the folder's own id.
// Sessions, pane layouts, history and the project's name and icon stay keyed by the project id;
// nothing they hold is rewritten.
//
// Migration and rollback:
// - The folders file (`project-folders.ts`, version 1) is read and never written here, so a build
//   from before adea#326 keeps reading it exactly as before: rolling back loses nothing.
// - With no file here yet (version 0) the first sync plans every instance from the stored folders
//   alone. It never reads a machine, so a project whose folders are on an offline machine
//   migrates like any other. Planning is deterministic: deleting this file (or rolling back and
//   forward again) gives the same ids.
// - A folder that cannot be placed (a second folder at one host and path, a host id this build
//   cannot read) is recorded as a conflict with no instance: it is never merged into another
//   instance or read as a folder on this computer.
// - Writes go through a temporary file and a rename; a failed write leaves the previous file. A
//   file of a later version is refused (`ProjectFolderStoreError`) and never rewritten.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type {
  ProjectFolder,
  ProjectInstance,
  ProjectInstanceConflict,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  isFolderHostId,
  planProjectInstances,
} from '../../../../../../packages/types/src/dev-runtime'
import { ProjectFolderStoreError } from './project-folders'

const PROJECT_INSTANCES_SCHEMA_VERSION = 1

export type ProjectInstanceStore = {
  /** The stored instances and conflicts; empty before the first sync. */
  read(): Readonly<{
    instances: readonly ProjectInstance[]
    conflicts: readonly ProjectInstanceConflict[]
  }>
  /**
   * Brings the instances in line with the folders (the migration on the first run). Writes only
   * when something changed, and answers the instances as they now stand.
   */
  sync(
    folders: readonly ProjectFolder[],
    mainRepoIds?: ReadonlyMap<string, string>
  ): readonly ProjectInstance[]
}

/** One file per scope, beside the folders file. */
export function projectInstancesPath(dataDir: string, scope: Scope): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]))
    .digest('hex')
  return join(dataDir, 'dev-runtime', 'project-instances', `instances-${digest}.json`)
}

const INSTANCE_KEYS = new Set([
  'instanceId',
  'projectId',
  'folderId',
  'hostId',
  'path',
  'main',
  'repoId',
  'rootId',
])

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= max

function validInstance(value: unknown): value is ProjectInstance {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some((key) => !INSTANCE_KEYS.has(key))) return false
  return (
    text(entry.instanceId, 64) &&
    text(entry.projectId, 64) &&
    text(entry.folderId, 64) &&
    text(entry.path, 4096) &&
    typeof entry.main === 'boolean' &&
    isFolderHostId(entry.hostId) &&
    (entry.repoId === undefined || text(entry.repoId, 64)) &&
    (entry.rootId === undefined || text(entry.rootId, 64)) &&
    // The main instance is the project id; any other is its folder's id.
    entry.instanceId === (entry.main ? entry.projectId : entry.folderId)
  )
}

function validConflict(value: unknown): value is ProjectInstanceConflict {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    Object.keys(entry).length === 3 &&
    text(entry.projectId, 64) &&
    text(entry.folderId, 64) &&
    (entry.reason === 'duplicate_location' || entry.reason === 'unknown_host')
  )
}

type StoredFile = { instances: ProjectInstance[]; conflicts: ProjectInstanceConflict[] }

function readFile(path: string): StoredFile | undefined {
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new ProjectFolderStoreError('the project instances file is not JSON')
  }
  const file = parsed as { schemaVersion?: unknown; instances?: unknown; conflicts?: unknown }
  if (typeof file !== 'object' || file === null)
    throw new ProjectFolderStoreError('the project instances file is not an object')
  if (file.schemaVersion !== PROJECT_INSTANCES_SCHEMA_VERSION)
    throw new ProjectFolderStoreError(
      `the project instances file has version ${String(file.schemaVersion)}, which this build cannot read`
    )
  if (
    !Array.isArray(file.instances) ||
    !file.instances.every(validInstance) ||
    !Array.isArray(file.conflicts) ||
    !file.conflicts.every(validConflict)
  )
    throw new ProjectFolderStoreError(
      'the project instances file has an entry this build cannot read'
    )
  return { instances: file.instances, conflicts: file.conflicts }
}

const sameConflicts = (
  left: readonly ProjectInstanceConflict[],
  right: readonly ProjectInstanceConflict[]
) => JSON.stringify(left) === JSON.stringify(right)

export function createProjectInstanceStore(input: {
  path: string
  /** Replaces the file write, for tests of a failed write. */
  write?: (path: string, data: string) => void
}): ProjectInstanceStore {
  const write =
    input.write ?? ((path: string, data: string) => writeFileSync(path, data, { mode: 0o600 }))
  const persist = (file: StoredFile) => {
    mkdirSync(dirname(input.path), { recursive: true, mode: 0o700 })
    const temporary = `${input.path}.${process.pid}.tmp`
    write(
      temporary,
      JSON.stringify({ schemaVersion: PROJECT_INSTANCES_SCHEMA_VERSION, ...file }, null, 2)
    )
    renameSync(temporary, input.path)
  }
  return {
    read() {
      return readFile(input.path) ?? { instances: [], conflicts: [] }
    },
    sync(folders, mainRepoIds) {
      const stored = readFile(input.path)
      const plan = planProjectInstances({
        folders,
        stored: stored?.instances ?? [],
        ...(mainRepoIds ? { mainRepoIds } : {}),
      })
      const conflicts = [...plan.conflicts]
      if (stored === undefined || plan.changed || !sameConflicts(stored.conflicts, conflicts))
        persist({ instances: [...plan.instances], conflicts })
      return plan.instances
    },
  }
}

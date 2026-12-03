// Which folders each project has, on this computer and on SSH machines (adea#316).
//
// The project register keeps a project's folders on this computer (its repository bindings) and
// `machine-roots` keeps the folders a person approved on each machine. This store holds what joins
// them: which approved machine roots a project has, and the facts a folder carries beyond its
// binding (when it was added, its label, its repository identity). One file per scope, written
// whole through a temporary file and a rename.
//
// Versions:
// - No file (version 0, before adea#316): every project's repository bindings are its folders on
//   this computer and no project has a folder on a machine. The first reconcile writes version 1
//   with one entry per binding, so a project imported before folders existed lists its folder.
// - 1: the entries below. A file with a later version is refused, never rewritten.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { ProjectFolder, Scope } from '../../../../../../packages/types/src/dev-runtime'
import {
  isFolderHostId,
  PROJECT_FOLDER_LABEL_MAX,
} from '../../../../../../packages/types/src/dev-runtime'

const PROJECT_FOLDERS_SCHEMA_VERSION = 1

export class ProjectFolderStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectFolderStoreError'
  }
}

/** One project's folders on this computer as the register binds them. */
type BoundProjectRepos = Readonly<{
  projectId: string
  repos: readonly Readonly<{ repoId: string; canonicalRoot: string }>[]
}>

export type ProjectFolderStore = {
  /** Every folder in the scope, or one project's, in the order they were added. */
  list(projectId?: string): readonly ProjectFolder[]
  add(folder: Omit<ProjectFolder, 'id' | 'addedAt'> & { addedAt?: string }): ProjectFolder
  remove(folderId: string): ProjectFolder | undefined
  /** Sets a folder's label or repository identity; a key given as undefined clears it. */
  update(
    folderId: string,
    patch: Partial<Pick<ProjectFolder, 'label' | 'repoIdentity'>>
  ): ProjectFolder | undefined
  /**
   * Brings the local entries in line with the register: a binding with no entry gets one (the
   * version 0 to 1 migration, and a repository bound by import), and an entry whose binding is
   * gone is dropped. Entries on machines whose root is no longer approved are dropped too when
   * `liveRootIds` is given. Writes only when something changed.
   */
  reconcile(bound: readonly BoundProjectRepos[], liveRootIds?: ReadonlySet<string>): void
}

/** One file per scope, named by a digest of it, beside the other dev runtime stores. */
export function projectFoldersPath(dataDir: string, scope: Scope): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]))
    .digest('hex')
  return join(dataDir, 'dev-runtime', 'project-folders', `folders-${digest}.json`)
}

const ENTRY_KEYS = new Set([
  'id',
  'projectId',
  'hostId',
  'path',
  'label',
  'repoIdentity',
  'addedAt',
  'repoId',
  'rootId',
])

function validEntry(value: unknown): value is ProjectFolder {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).some((key) => !ENTRY_KEYS.has(key))) return false
  const text = (key: string, max: number, optional = false) =>
    entry[key] === undefined
      ? optional
      : typeof entry[key] === 'string' &&
        (entry[key] as string).length > 0 &&
        (entry[key] as string).length <= max
  if (
    !text('id', 64) ||
    !text('projectId', 64) ||
    !text('path', 4096) ||
    !text('addedAt', 64) ||
    !text('label', PROJECT_FOLDER_LABEL_MAX, true) ||
    !text('repoIdentity', 2048, true) ||
    !text('repoId', 64, true) ||
    !text('rootId', 64, true)
  )
    return false
  if (!isFolderHostId(entry.hostId)) return false
  // A folder on this computer is a repository binding; one on a machine is an approved root.
  return entry.hostId === 'local'
    ? entry.repoId !== undefined && entry.rootId === undefined
    : entry.rootId !== undefined && entry.repoId === undefined
}

/** The stored entries, or undefined when there is no file yet (version 0). */
function readEntries(path: string): ProjectFolder[] | undefined {
  if (!existsSync(path)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new ProjectFolderStoreError('the project folders file is not JSON')
  }
  const file = parsed as { schemaVersion?: unknown; folders?: unknown }
  if (typeof file !== 'object' || file === null)
    throw new ProjectFolderStoreError('the project folders file is not an object')
  if (file.schemaVersion !== PROJECT_FOLDERS_SCHEMA_VERSION)
    throw new ProjectFolderStoreError(
      `the project folders file has version ${String(file.schemaVersion)}, which this build cannot read`
    )
  if (!Array.isArray(file.folders) || !file.folders.every(validEntry))
    throw new ProjectFolderStoreError(
      'the project folders file has an entry this build cannot read'
    )
  return file.folders
}

export function createProjectFolderStore(input: {
  path: string
  now?: () => Date
}): ProjectFolderStore {
  const now = input.now ?? (() => new Date())
  // Read on every call, so two windows of one app never write over each other's change with a
  // stale copy; the file is small.
  const load = (): { entries: ProjectFolder[]; stored: boolean } => {
    const entries = readEntries(input.path)
    return { entries: entries ?? [], stored: entries !== undefined }
  }
  const persist = (entries: readonly ProjectFolder[]) => {
    mkdirSync(dirname(input.path), { recursive: true, mode: 0o700 })
    const temporary = `${input.path}.${process.pid}.tmp`
    writeFileSync(
      temporary,
      JSON.stringify({ schemaVersion: PROJECT_FOLDERS_SCHEMA_VERSION, folders: entries }, null, 2),
      { mode: 0o600 }
    )
    renameSync(temporary, input.path)
  }

  return {
    list(projectId) {
      const { entries } = load()
      return projectId === undefined
        ? entries
        : entries.filter((entry) => entry.projectId === projectId)
    },

    add(folder) {
      const { entries } = load()
      const created: ProjectFolder = {
        id: randomUUID(),
        projectId: folder.projectId,
        hostId: folder.hostId,
        path: folder.path,
        ...(folder.label ? { label: folder.label } : {}),
        ...(folder.repoIdentity ? { repoIdentity: folder.repoIdentity } : {}),
        addedAt: folder.addedAt ?? now().toISOString(),
        ...(folder.repoId ? { repoId: folder.repoId } : {}),
        ...(folder.rootId ? { rootId: folder.rootId } : {}),
      }
      if (!validEntry(created)) throw new ProjectFolderStoreError('that folder cannot be stored')
      persist([...entries, created])
      return created
    },

    remove(folderId) {
      const { entries } = load()
      const found = entries.find((entry) => entry.id === folderId)
      if (!found) return undefined
      persist(entries.filter((entry) => entry.id !== folderId))
      return found
    },

    update(folderId, patch) {
      const { entries } = load()
      const found = entries.find((entry) => entry.id === folderId)
      if (!found) return undefined
      const next: Record<string, unknown> = { ...found }
      for (const key of ['label', 'repoIdentity'] as const) {
        if (!(key in patch)) continue
        if (patch[key]) next[key] = patch[key]
        else delete next[key]
      }
      if (JSON.stringify(next) === JSON.stringify(found)) return found
      if (!validEntry(next)) throw new ProjectFolderStoreError('that folder cannot be stored')
      persist(entries.map((entry) => (entry.id === folderId ? next : entry)))
      return next
    },

    reconcile(bound, liveRootIds) {
      const { entries, stored } = load()
      const repos = new Map<string, { projectId: string; canonicalRoot: string }>()
      for (const project of bound)
        for (const repo of project.repos)
          repos.set(`${project.projectId}\u0000${repo.repoId}`, {
            projectId: project.projectId,
            canonicalRoot: repo.canonicalRoot,
          })
      let moved = false
      const kept = entries
        .filter((entry) =>
          entry.hostId === 'local'
            ? repos.has(`${entry.projectId}\u0000${entry.repoId}`)
            : liveRootIds === undefined || liveRootIds.has(entry.rootId!)
        )
        .map((entry) => {
          // The binding's canonical root is the folder's path; a re-proven root may move it.
          const repo =
            entry.hostId === 'local'
              ? repos.get(`${entry.projectId}\u0000${entry.repoId}`)
              : undefined
          if (!repo || repo.canonicalRoot === entry.path) return entry
          moved = true
          return { ...entry, path: repo.canonicalRoot }
        })
      const known = new Set(
        kept.flatMap((entry) =>
          entry.hostId === 'local' ? [`${entry.projectId}\u0000${entry.repoId}`] : []
        )
      )
      const addedAt = now().toISOString()
      const added: ProjectFolder[] = []
      for (const project of bound)
        for (const repo of project.repos) {
          if (known.has(`${project.projectId}\u0000${repo.repoId}`)) continue
          added.push({
            id: randomUUID(),
            projectId: project.projectId,
            hostId: 'local',
            path: repo.canonicalRoot,
            addedAt,
            repoId: repo.repoId,
          })
        }
      const unchanged = !moved && added.length === 0 && kept.length === entries.length
      if (unchanged && (stored || entries.length === 0)) return
      persist([...kept, ...added])
    },
  }
}

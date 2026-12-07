/*
 * The folders a project has, on this computer and on other machines, and how one is chosen: a
 * project lists any number of folders, each on one host, and a launch names the folder it runs in.
 * Pure and small, so the eager sidebar and the desktop shell share one rule; `dev-runtime`
 * re-exports all of it.
 */
import { LOCAL_FOLDER_HOST_ID, parseFolderHostId, type FolderHostId } from './machine-host'

/**
 * One folder of a project. A folder on this computer is one of the project's repository bindings
 * (`repoId`); a folder on an SSH machine is one of that machine's approved roots (`rootId`). The
 * host id is read relative to the runtime that lists it, as every folder host id is.
 *
 * The shape follows Orca's ProjectHostSetup (https://github.com/stablyai/orca,
 * src/shared/project/project-types.ts at d219a087441e7bf0f339d558561082fb8d5cfa54), MIT License,
 * Copyright (c) 2026 Lovecast Inc. Changes: Adea's folder host ids, a local repository binding
 * or an approved machine root in place of Orca's repo row, and no setup state.
 */
export type ProjectFolder = Readonly<{
  id: string
  projectId: string
  hostId: FolderHostId
  /** The canonical directory on that host. */
  path: string
  /** The person's name for the folder, when they gave one. */
  label?: string
  /** The repository the folder holds, by its canonical git remote (`host/owner/repo`). */
  repoIdentity?: string
  addedAt: string
  /** A folder on this computer: the project's repository binding it is. */
  repoId?: string
  /** A folder on an SSH machine: the approved root it is. */
  rootId?: string
  /**
   * The project instance this folder is (adea#326): the project id for its main folder, the
   * folder's own id for any other. Older hosts leave it out; `planProjectInstances` gives the same.
   */
  instanceId?: string
}>

/** The longest folder label a record keeps. */
export const PROJECT_FOLDER_LABEL_MAX = 128
/** The most folders one project keeps. */
export const PROJECT_FOLDERS_MAX = 64

/** One spelling for a folder across hosts: two `/repo` paths on two machines never collide. */
export function projectFolderKey(folder: Pick<ProjectFolder, 'hostId' | 'path'>): string {
  return `${folder.hostId}::${folder.path}`
}

export function isLocalProjectFolder(folder: Pick<ProjectFolder, 'hostId'>): boolean {
  return folder.hostId === LOCAL_FOLDER_HOST_ID
}

/** What a launch or a read names: a folder by id, or by its host and path. */
export type ProjectFolderRef = Readonly<{
  projectId: string
  folderId?: string
  hostId?: FolderHostId
  path?: string
}>

export type ProjectFolderResolution =
  | Readonly<{ kind: 'resolved'; folder: ProjectFolder }>
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'ambiguous'; candidates: readonly ProjectFolder[] }>

/**
 * The one folder a ref names in a project. A ref with a folder id names that folder or nothing. A
 * ref with a host names a folder on that host (and at that path when it gives one). A ref with
 * only a path names it on whichever host has it, and is ambiguous when two hosts do: it is never
 * read as this computer's because a local folder happens to share the path. A bare project ref
 * names its only folder. Missing and ambiguous are answers, never a local fallback.
 *
 * The rule follows Orca's resolveWorktreeExecutionHost (https://github.com/stablyai/orca,
 * src/shared/execution-host/worktree-execution-host-resolution.ts at
 * d219a087441e7bf0f339d558561082fb8d5cfa54), MIT License, Copyright (c) 2026 Lovecast Inc.
 * Changes: project folders in place of repo rows, and a path as a ref of its own.
 */
export function resolveProjectFolder(
  folders: readonly ProjectFolder[],
  ref: ProjectFolderRef
): ProjectFolderResolution {
  const own = folders.filter(
    (folder) => folder.projectId === ref.projectId && parseFolderHostId(folder.hostId) !== undefined
  )
  if (ref.folderId !== undefined) {
    const folder = own.find((candidate) => candidate.id === ref.folderId)
    if (!folder) return { kind: 'missing' }
    // A ref that also names a host or path must agree with the folder it names.
    if (ref.hostId !== undefined && ref.hostId !== folder.hostId) return { kind: 'missing' }
    if (ref.path !== undefined && ref.path !== folder.path) return { kind: 'missing' }
    return { kind: 'resolved', folder }
  }
  if (ref.hostId !== undefined && parseFolderHostId(ref.hostId) === undefined)
    return { kind: 'missing' }
  const candidates = own.filter(
    (folder) =>
      (ref.hostId === undefined || folder.hostId === ref.hostId) &&
      (ref.path === undefined || folder.path === ref.path)
  )
  const first = candidates[0]
  if (!first) return { kind: 'missing' }
  if (candidates.length > 1) return { kind: 'ambiguous', candidates }
  return { kind: 'resolved', folder: first }
}

/** Where work in a resolved folder runs: this computer's repository, or a machine's root. */
export type ProjectFolderTarget =
  | Readonly<{ kind: 'local'; folder: ProjectFolder; repoId: string; path: string }>
  | Readonly<{ kind: 'machine'; folder: ProjectFolder; rootId: string; machine: string }>
  | Readonly<{ kind: 'peer'; folder: ProjectFolder; machineId: string; path: string }>

/**
 * The launch target of a resolution, or undefined when there is none to run in: a folder on an
 * SSH machine runs through that machine's root and never through a local path, a folder on a
 * directly paired machine runs in that machine's own Dev Runtime (adea#315), and a folder on an
 * account device has no target here yet.
 */
export function projectFolderTarget(
  resolution: ProjectFolderResolution
): ProjectFolderTarget | undefined {
  if (resolution.kind !== 'resolved') return undefined
  const folder = resolution.folder
  const host = parseFolderHostId(folder.hostId)
  if (!host) return undefined
  if (host.kind === 'local')
    return folder.repoId
      ? { kind: 'local', folder, repoId: folder.repoId, path: folder.path }
      : undefined
  if (host.kind === 'ssh')
    return folder.rootId
      ? { kind: 'machine', folder, rootId: folder.rootId, machine: host.id }
      : undefined
  if (host.kind === 'direct') return { kind: 'peer', folder, machineId: host.id, path: folder.path }
  return undefined
}

/**
 * The other hosts that hold the same repository as `folder`, in folder order: the hosts of the
 * project's folders whose canonical remote matches. A folder with no remote has none.
 */
export function projectFolderAlsoOn(
  folders: readonly Pick<ProjectFolder, 'id' | 'hostId' | 'repoIdentity'>[],
  folder: Pick<ProjectFolder, 'id' | 'hostId' | 'repoIdentity'>
): FolderHostId[] {
  if (!folder.repoIdentity) return []
  const hosts: FolderHostId[] = []
  for (const other of folders) {
    if (other.id === folder.id || other.hostId === folder.hostId) continue
    if (other.repoIdentity !== folder.repoIdentity || hosts.includes(other.hostId)) continue
    hosts.push(other.hostId)
  }
  return hosts
}

// ─── Repository identity ────────────────────────────────────────────────────
//
// Ported from t3code's parseGitRemoteRepository and canonicalRepositoryPath
// (https://github.com/pingdotgg/t3code, packages/shared/src/git.ts at
// 9b419ae7f490f6e7a626c151ea2c251f47e06882), MIT License, Copyright (c) 2026 T3 Tools Inc.
// Changes: undefined instead of null, and no `keepGitSuffix` option.

const stripGitSuffix = (path: string) => path.replace(/\.git$/i, '')

function canonicalPathSegment(segment: string): string {
  try {
    // Lowercase before encoding: lowercasing the escape `%C3%84` never reaches the `Ä` it names.
    return encodeURIComponent(decodeURIComponent(segment).toLowerCase()).toLowerCase()
  } catch {
    return segment.toLowerCase()
  }
}

function canonicalRepositoryPath(path: string): string {
  return path.split('/').map(canonicalPathSegment).join('/')
}

/**
 * The repository a git remote names, as `host/path` in one lower-case spelling with no port,
 * user, password or `.git` suffix: `git@github.com:Org/Repo.git` and
 * `https://github.com/org/repo` share one key. Undefined for a remote that names no host (a local
 * path), since such a key would mean different repositories on different machines.
 */
export function canonicalGitRemoteKey(value: string): string | undefined {
  const trimmed = value.trim().replace(/\/+$/g, '')
  if (trimmed.length === 0 || trimmed.length > 2048) return undefined
  const normalized = trimmed.toLowerCase()
  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      const url = new URL(normalized)
      const path = canonicalRepositoryPath(url.pathname.replace(/\/+$/, ''))
      const segments = path.split('/').filter((segment) => segment.length > 0)
      if (!url.hostname || segments.length < 2) return undefined
      return `${url.hostname}/${stripGitSuffix(segments.join('/')).replace(/\/+$/, '')}`
    } catch {
      return undefined
    }
  }
  // A userless one-letter prefix is a Windows drive, not an SCP host.
  if (/^[a-z]:/i.test(normalized)) return undefined
  const scp =
    /^(?:[^-@/\\:\s][^/\\:\s]*@)?(\[[0-9a-f:.]+\]|[^@:/\\\s[\]]+):\/?((?:[^/\s]| )+(?:\/+(?:[^/\s]| )+)+)$/i.exec(
      normalized
    )
  const host = scp?.[1]
  const scpPath = scp?.[2]
  if (!host || !scpPath) return undefined
  const path = stripGitSuffix(canonicalRepositoryPath(scpPath.replace(/\/+/g, '/'))).replace(
    /\/+$/,
    ''
  )
  if (!host.startsWith('[')) return `${host}/${path}`
  try {
    // Spell an IPv6 host as the URL branch does, so `[::1]:a/b` and `ssh://[::1]/a/b` share a key.
    return `${new URL(`ssh://${host}`).hostname}/${path}`
  } catch {
    return undefined
  }
}

const remoteRank = (name: string) => (name === 'origin' ? 0 : name === 'upstream' ? 1 : 2)

/**
 * A checkout's repository identity from its remotes: `origin` when it names a host, then
 * `upstream`, then the first other remote by name that does. Undefined when none does.
 */
export function repositoryIdentityOf(
  remotes: readonly Readonly<{ name: string; url: string }>[]
): string | undefined {
  const ordered = remotes.toSorted(
    (left, right) =>
      remoteRank(left.name) - remoteRank(right.name) || left.name.localeCompare(right.name)
  )
  for (const remote of ordered) {
    const key = canonicalGitRemoteKey(remote.url)
    if (key) return key
  }
  return undefined
}

/**
 * `git config --get-regexp '^remote\..*\.url$'` output as remotes: one `remote.<name>.url <url>`
 * line each. Lines that are not one are skipped.
 */
export function parseGitRemoteConfig(output: string): { name: string; url: string }[] {
  const remotes: { name: string; url: string }[] = []
  for (const line of output.split('\n')) {
    const match = /^remote\.(.+)\.url\s+(\S.*)$/.exec(line.trim())
    if (match?.[1] && match[2]) remotes.push({ name: match[1], url: match[2].trim() })
  }
  return remotes
}

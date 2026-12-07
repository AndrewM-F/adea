/*
 * One project, one machine, one folder (adea#326). A project instance is bound to exactly one
 * execution host and one canonical directory on that host; the same repository on two machines
 * is two instances, never one project with two folders. Projects stored before this (adea#316,
 * a project with folders on several machines) are split into one instance per folder.
 *
 * The split keeps every identifier: sessions, pane layouts, history and the project's own name,
 * icon and colour stay keyed by the source project id, and each instance names the folder it is.
 * The main folder's instance takes the project id itself, so a project with one folder (nearly
 * every project) looks and behaves exactly as it did. Every other folder's instance takes the
 * folder's id, which is already a stable UUID. Planning is deterministic, so running it again (or
 * again after a rollback deleted its record) gives the same ids.
 *
 * Pure and small, like `machine-host`: the sidebar and the desktop shell share one rule.
 */
import { parseFolderHostId, type FolderHostId } from './machine-host'
import type { ProjectFolder } from './project-folders'

/** One project instance: a project on one host, in one canonical directory there. */
export type ProjectInstance = Readonly<{
  /** The source project id for the main folder's instance; the folder's id for any other. */
  instanceId: string
  /** The project its sessions, layouts, history and name stay keyed by. */
  projectId: string
  /** The folder this instance is. */
  folderId: string
  /** The stable id of the machine the folder is on. */
  hostId: FolderHostId
  /** The canonical directory on that machine. Never read as a path on any other machine. */
  path: string
  /** The project's main folder: the instance that carries the project id. */
  main: boolean
  /** A folder on this computer: its repository binding. */
  repoId?: string
  /** A folder on an SSH machine: its approved root. */
  rootId?: string
}>

/** Why a folder got no instance of its own: it is listed, never guessed at. */
export type ProjectInstanceConflictReason =
  /** A second folder of the project at the same host and path. */
  | 'duplicate_location'
  /** The folder names a host id this build cannot read. */
  | 'unknown_host'

export type ProjectInstanceConflict = Readonly<{
  projectId: string
  folderId: string
  reason: ProjectInstanceConflictReason
}>

export type ProjectInstancePlan = Readonly<{
  instances: readonly ProjectInstance[]
  conflicts: readonly ProjectInstanceConflict[]
  /** Whether `instances` differs from what was stored. */
  changed: boolean
}>

type PlannedFolder = Pick<
  ProjectFolder,
  'id' | 'projectId' | 'hostId' | 'path' | 'repoId' | 'rootId'
>

/**
 * The folder a project's main instance is: the one already holding the project id, else its first
 * repository on this computer (`mainRepoId`, the binding's first), else its first folder on this
 * computer, else its first folder anywhere (a project whose only folders are on machines).
 */
function mainFolder(
  folders: readonly PlannedFolder[],
  mainRepoId: string | undefined
): PlannedFolder | undefined {
  return (
    (mainRepoId === undefined
      ? undefined
      : folders.find((folder) => folder.hostId === 'local' && folder.repoId === mainRepoId)) ??
    folders.find((folder) => folder.hostId === 'local') ??
    folders[0]
  )
}

const sameInstance = (left: ProjectInstance, right: ProjectInstance) =>
  left.instanceId === right.instanceId &&
  left.projectId === right.projectId &&
  left.folderId === right.folderId &&
  left.hostId === right.hostId &&
  left.path === right.path &&
  left.main === right.main &&
  left.repoId === right.repoId &&
  left.rootId === right.rootId

/**
 * The instances the folders make, given the ones stored. A stored instance keeps its id for as
 * long as its folder exists (its path follows a re-proven root; its host never changes); an
 * instance whose folder is gone is dropped; a new folder gets an instance of its own id. The
 * project id is given to a main folder only when the project has no instance yet, so it never
 * moves onto a folder whose sessions and layouts are already keyed by another instance.
 *
 * A folder this build cannot place (a second folder at the same host and path, a host id it
 * cannot read) is a conflict and gets no instance: it is never merged into another or read as a
 * folder on this computer. Idempotent: planning again over the result changes nothing.
 */
export function planProjectInstances(input: {
  folders: readonly PlannedFolder[]
  stored: readonly ProjectInstance[]
  /** Each project's first repository on this computer, by project id. */
  mainRepoIds?: ReadonlyMap<string, string>
}): ProjectInstancePlan {
  const conflicts: ProjectInstanceConflict[] = []
  const byProject = new Map<string, PlannedFolder[]>()
  for (const folder of input.folders) {
    if (!parseFolderHostId(folder.hostId)) {
      conflicts.push({ projectId: folder.projectId, folderId: folder.id, reason: 'unknown_host' })
      continue
    }
    const list = byProject.get(folder.projectId) ?? []
    if (list.some((other) => other.hostId === folder.hostId && other.path === folder.path)) {
      conflicts.push({
        projectId: folder.projectId,
        folderId: folder.id,
        reason: 'duplicate_location',
      })
      continue
    }
    list.push(folder)
    byProject.set(folder.projectId, list)
  }

  const storedByFolder = new Map(input.stored.map((instance) => [instance.folderId, instance]))
  const instances: ProjectInstance[] = []
  for (const [projectId, folders] of byProject) {
    const kept = folders.flatMap((folder) => {
      const stored = storedByFolder.get(folder.id)
      return stored && stored.projectId === projectId ? [stored] : []
    })
    // The project id goes to a folder only while no folder of the project has an instance yet:
    // once instances exist it never moves onto a folder whose sessions are keyed elsewhere.
    const main =
      kept.length === 0 ? mainFolder(folders, input.mainRepoIds?.get(projectId)) : undefined
    for (const folder of folders) {
      const stored = kept.find((instance) => instance.folderId === folder.id)
      const isMain = stored ? stored.main : folder.id === main?.id
      instances.push({
        instanceId: stored?.instanceId ?? (isMain ? projectId : folder.id),
        projectId,
        folderId: folder.id,
        hostId: folder.hostId,
        path: folder.path,
        main: isMain,
        ...(folder.repoId ? { repoId: folder.repoId } : {}),
        ...(folder.rootId ? { rootId: folder.rootId } : {}),
      })
    }
  }

  const changed =
    instances.length !== input.stored.length ||
    instances.some((instance, index) => !sameInstance(instance, input.stored[index]!))
  return { instances, conflicts, changed }
}

/** What a session (or any record keyed by its project) says about where it ran. */
export type ProjectInstanceRef = Readonly<{
  projectId: string
  repoId?: string
  rootId?: string
  hostId?: FolderHostId
  path?: string
}>

export type ProjectInstanceResolution =
  | Readonly<{ kind: 'resolved'; instance: ProjectInstance }>
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'ambiguous'; candidates: readonly ProjectInstance[] }>

/**
 * The instance a session belongs to. A repository binding names a folder on this computer, a root
 * names one on an SSH machine, a host and path name one anywhere. A ref that names nothing belongs
 * to the project's only instance, and is ambiguous when there are several: it is never placed on
 * the main instance (or on this computer) by default. Missing and ambiguous are answers.
 */
export function resolveProjectInstance(
  instances: readonly ProjectInstance[],
  ref: ProjectInstanceRef
): ProjectInstanceResolution {
  const own = instances.filter((instance) => instance.projectId === ref.projectId)
  let candidates: ProjectInstance[]
  if (ref.repoId !== undefined)
    candidates = own.filter(
      (instance) => instance.hostId === 'local' && instance.repoId === ref.repoId
    )
  else if (ref.rootId !== undefined)
    candidates = own.filter((instance) => instance.rootId === ref.rootId)
  else if (ref.hostId !== undefined || ref.path !== undefined)
    candidates = own.filter(
      (instance) =>
        (ref.hostId === undefined || instance.hostId === ref.hostId) &&
        (ref.path === undefined || instance.path === ref.path)
    )
  else candidates = own
  const first = candidates[0]
  if (!first) return { kind: 'missing' }
  if (candidates.length > 1) return { kind: 'ambiguous', candidates }
  return { kind: 'resolved', instance: first }
}

/** The nav id of an instance's row: the project id for the main one, distinct for any other. */
export function projectInstanceRowId(instance: Pick<ProjectInstance, 'instanceId' | 'main'>) {
  return instance.main ? instance.instanceId : `instance:${instance.instanceId}`
}

// ─── Execution location icon ─────────────────────────────────────────────────

/** The automatic icon of a project's row, from where it runs. */
export type ExecutionLocationIcon = 'cloud' | 'macos' | 'windows' | 'linux' | 'machine'

/** The OS a host reported, as a name: `darwin`, `win32`, `linux` or a display name. */
function osFamily(os: string | undefined): 'macos' | 'windows' | 'linux' | undefined {
  if (!os) return undefined
  const value = os.trim().toLowerCase()
  if (value === 'darwin' || value === 'macos' || value === 'mac os' || value === 'os x')
    return 'macos'
  if (value === 'win32' || value === 'windows') return 'windows'
  if (value === 'linux') return 'linux'
  return undefined
}

/**
 * The automatic icon for a location: a cloud machine is a cloud whatever it runs, else the OS the
 * host itself reported, else a generic machine. The OS is never guessed from a host name.
 */
export function executionLocationIcon(
  facts: Readonly<{ kind?: string | undefined; os?: string | undefined }>
): ExecutionLocationIcon {
  if (facts.kind === 'cloud') return 'cloud'
  return osFamily(facts.os) ?? 'machine'
}

/** The icon keys that mean "nobody chose one": the project then wears its automatic icon. */
export const AUTOMATIC_PROJECT_ICON_KEYS: ReadonlySet<string> = new Set(['', 'folder'])

/** Whether a stored icon key is a person's own choice rather than the default. */
export function isCustomProjectIcon(iconKey: string | null | undefined): iconKey is string {
  return typeof iconKey === 'string' && !AUTOMATIC_PROJECT_ICON_KEYS.has(iconKey)
}

export type ProjectIconPresentation =
  | Readonly<{ kind: 'custom'; iconKey: string }>
  | Readonly<{ kind: 'automatic'; icon: ExecutionLocationIcon }>
  | Readonly<{ kind: 'default' }>

/**
 * What a project row draws: the person's icon whenever they chose one (no host change replaces
 * it), else the automatic icon of its resolved location, else the default folder.
 */
export function projectIconPresentation(
  iconKey: string | null | undefined,
  location: ExecutionLocationIcon | undefined
): ProjectIconPresentation {
  if (isCustomProjectIcon(iconKey)) return { kind: 'custom', iconKey }
  return location ? { kind: 'automatic', icon: location } : { kind: 'default' }
}

const OS_WORDS: Readonly<Record<'macos' | 'windows' | 'linux', string>> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
}

/**
 * The row's hover and focus text: the machine's exact nickname, its OS when the host reported one,
 * the folder and whether it can be reached. Shown with a custom icon too, since that icon says
 * nothing about the machine.
 */
export function executionLocationLabel(
  facts: Readonly<{
    title: string
    os?: string | undefined
    path: string
    reach?: string | null | undefined
  }>
): string {
  const os = osFamily(facts.os)
  return [facts.title, os ? OS_WORDS[os] : undefined, facts.path, facts.reach || undefined]
    .filter(Boolean)
    .join(' · ')
}

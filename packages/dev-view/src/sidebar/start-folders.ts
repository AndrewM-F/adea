// Where New session starts in a project with more than one folder (adea#316): every folder the
// project has, on this computer and on machines, and the one the person used last. New session
// starts at once in that folder; the picker beside it starts in another and remembers it. Pure
// apart from the per-project choice kept in this browser's storage.
import type { NavHost } from '@adea-ai/workspace-nav/model'

import type { DevNavLocationTarget, DevNavProjectFolder } from './dev-nav-model'

/** One folder New session can start in. */
export type DevStartFolder = Readonly<{
  /** The folder's id in `dev.project.folderList`. */
  id: string
  /** The person's label for the folder, else the last part of its path. */
  name: string
  /** The machine it is on, as the person named it: "This computer" for a folder here. */
  where: string
  host: NavHost
  /** The project's main folder: its first repository on this computer. */
  main: boolean
  /** A folder on this computer: the repository binding it is. */
  repoId?: string
  /** A folder on a machine: what opening it selects. */
  location?: DevNavLocationTarget
}>

/** The last part of a folder's path, for a folder with no label. */
export function folderName(folder: Pick<DevNavProjectFolder, 'label' | 'path'>): string {
  if (folder.label) return folder.label
  const parts = folder.path.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? folder.path
}

/**
 * The folders of one project New session can start in: its folders on this computer that are
 * among its bound repositories (the main one first), then its folders on machines that are listed
 * under it. A folder that cannot be opened from here (no binding, no listed machine) is left out.
 */
export function projectStartFolders(input: {
  projectId: string
  /** The project's bound repositories here, its main one first. */
  repoIds: readonly string[]
  folders: readonly DevNavProjectFolder[]
  locationTargets: ReadonlyMap<string, DevNavLocationTarget>
  localHost: NavHost
  /** The mark a machine folder's row carries (by its root id), when the row is listed. */
  rootHost?: (rootId: string) => NavHost | undefined
}): DevStartFolder[] {
  const own = input.folders.filter((folder) => folder.projectId === input.projectId)
  const main = input.repoIds[0]
  const local = own
    .filter((folder) => folder.hostId === 'local' && folder.repoId !== undefined)
    .filter((folder) => input.repoIds.includes(folder.repoId!))
    .toSorted(
      (left, right) => input.repoIds.indexOf(left.repoId!) - input.repoIds.indexOf(right.repoId!)
    )
    .map((folder): DevStartFolder => ({
      id: folder.id,
      name: folderName(folder),
      where: input.localHost.title,
      host: input.localHost,
      main: folder.repoId === main,
      repoId: folder.repoId!,
    }))
  const machines = own.flatMap((folder): DevStartFolder[] => {
    if (folder.hostId === 'local' || !folder.rootId) return []
    const location = input.locationTargets.get(folder.rootId)
    if (!location || location.project?.id !== input.projectId) return []
    return [
      {
        id: folder.id,
        name: folderName({ ...(folder.label ? { label: folder.label } : {}), path: folder.path }),
        where: location.machineTitle,
        host: input.rootHost?.(folder.rootId) ?? hostOf(location),
        main: false,
        location,
      },
    ]
  })
  return [...local, ...machines]
}

function hostOf(location: DevNavLocationTarget): NavHost {
  const off = location.connection === 'unreachable' || location.connection === 'needs_login'
  return {
    kind: 'server',
    title: location.machineTitle,
    label: `On ${location.machineTitle}`,
    off,
  }
}

/**
 * The folder New session starts in: the one remembered for the project while it is still one of
 * its folders, else the main folder, else (a project with no folder here) its first on a machine.
 */
export function chosenStartFolder(
  folders: readonly DevStartFolder[],
  rememberedId: string | undefined
): DevStartFolder | undefined {
  return (
    folders.find((folder) => folder.id === rememberedId) ??
    folders.find((folder) => folder.main) ??
    (folders.some((folder) => folder.repoId !== undefined)
      ? undefined
      : folders.find((folder) => folder.location !== undefined))
  )
}

const STORAGE_PREFIX = 'adea.dev.new-session-folder.'

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** The folder New session last started in for this project, as this browser remembers it. */
export function readNewSessionFolder(projectId: string): string | undefined {
  try {
    return storage()?.getItem(STORAGE_PREFIX + projectId) ?? undefined
  } catch {
    return undefined
  }
}

/** Remembers where New session started; a storage that refuses only loses the memory. */
export function writeNewSessionFolder(projectId: string, folderId: string): void {
  try {
    storage()?.setItem(STORAGE_PREFIX + projectId, folderId)
  } catch {
    // Private mode or a full store: New session still starts, in the default next time.
  }
}

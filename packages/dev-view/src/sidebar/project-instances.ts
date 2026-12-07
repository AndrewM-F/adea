/*
 * The Dev sidebar's project instances (adea#326): one row per project, machine and folder. A
 * project whose folders are on several machines (adea#316) lists one row for each, so the same
 * repository on two machines reads as two projects. The main folder's row keeps the project id;
 * any other folder's row is `instance:<folder id>`. Every row stays bound to its source project
 * for sessions, history, settings and its name and icon.
 *
 * Pure: no Solid, no DOM. Hosts that report instance ids are followed; older ones get the same
 * ids from `planProjectInstances`.
 */
import {
  executionLocationIcon,
  executionLocationLabel,
  planProjectInstances,
  projectInstanceRowId,
  type ExecutionLocationIcon,
  type ProjectInstance,
} from '@adea-ai/types/project-binding'
import type { FolderHostId } from '@adea-ai/types/machine-host'

import type { DevNavProjectFolder } from './dev-nav-model'

/** One project row's binding: the machine and the folder it is. */
export type DevNavInstanceRow = Readonly<{
  /** The row's nav id. */
  rowId: string
  /** The source project: sessions, settings and the name are its. */
  projectId: string
  instanceId: string
  folderId: string
  main: boolean
  hostId: FolderHostId
  path: string
  repoId?: string
  rootId?: string
  /** The machine's name, for the row's words. */
  hostTitle: string
  /** The automatic icon, its hover and focus text, and whether the machine is out of reach. */
  location: Readonly<{ icon: ExecutionLocationIcon; label: string; off: boolean }>
}>

/** What the sidebar knows about a folder's machine. */
export type DevNavInstanceHost = Readonly<{
  title: string
  /** The kind the person gave it (`cloud` wins over the OS). */
  kind?: string
  /** The OS the host itself reported; never guessed from a name. */
  os?: string
  /** Reachability words for the tooltip; absent for this computer. */
  reach?: string
  off: boolean
}>

/**
 * Each folder's instance: the id the host reported, else the one `planProjectInstances` gives
 * (the same rule the host applies), in folder order.
 */
export function navProjectInstances(
  folders: readonly DevNavProjectFolder[],
  mainRepoIds: ReadonlyMap<string, string>
): ProjectInstance[] {
  const planned = new Map(
    planProjectInstances({
      folders,
      stored: [],
      mainRepoIds,
    }).instances.map((instance) => [instance.folderId, instance])
  )
  return folders.flatMap((folder): ProjectInstance[] => {
    const plannedInstance = planned.get(folder.id)
    if (!plannedInstance) return []
    if (!folder.instanceId) return [plannedInstance]
    const main = folder.instanceId === folder.projectId
    return [{ ...plannedInstance, instanceId: folder.instanceId, main }]
  })
}

/** A row's binding with its automatic icon and tooltip. */
export function instanceRow(
  instance: ProjectInstance,
  host: DevNavInstanceHost
): DevNavInstanceRow {
  return {
    rowId: projectInstanceRowId(instance),
    projectId: instance.projectId,
    instanceId: instance.instanceId,
    folderId: instance.folderId,
    main: instance.main,
    hostId: instance.hostId,
    path: instance.path,
    ...(instance.repoId ? { repoId: instance.repoId } : {}),
    ...(instance.rootId ? { rootId: instance.rootId } : {}),
    hostTitle: host.title,
    location: {
      icon: executionLocationIcon({ kind: host.kind, os: host.os }),
      label: executionLocationLabel({
        title: host.title,
        os: host.os,
        path: instance.path,
        reach: host.reach,
      }),
      off: host.off,
    },
  }
}

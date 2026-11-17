import { createSignal } from 'solid-js'
import type { Scope } from '@adea-ai/types/dev-runtime'

import { devProjectDisplayName, type DevProjectNames, type DevRuntimeService } from './platform'
import type { ArchivedSessionSummary } from './sidebar/archive-shelf-model'
import {
  deleteArchivedSession,
  listArchivedSessions,
  restoreArchivedSession,
  type ArchiveOperationFence,
} from './utility-archive-operations'

export type { ArchivedSessionSummary } from './sidebar/archive-shelf-model'
export { archiveTimeLabel } from './sidebar/archive-shelf-model'

/** One project's archived sessions, newest first. */
export type ArchivedSessionGroup = Readonly<{
  projectId: string
  name: string
  items: readonly ArchivedSessionSummary[]
}>

export type ArchivedSessionsClient = Readonly<{
  /** The scope reads and changes go to; absent until a runtime channel is bound. */
  scope(): Scope | undefined
  list(): Promise<readonly ArchivedSessionSummary[]>
  /** Names of the runtime's local projects, read from its projection. */
  localProjectNames(): Promise<DevProjectNames>
  restore(item: ArchivedSessionSummary): Promise<void>
  remove(item: ArchivedSessionSummary): Promise<void>
}>

// Settings and the Dev view share one runtime; a change made here reloads Dev's
// projection so a restored session shows up in the sidebar at once.
const [revision, setRevision] = createSignal(0)

/** Bumps whenever Settings restores or deletes an archived session. */
export const archivedSessionsRevision = revision

function sameScope(a: Scope | undefined, b: Scope): boolean {
  return (
    a !== undefined &&
    a.accountId === b.accountId &&
    a.workspaceId === b.workspaceId &&
    a.runtimeNodeId === b.runtimeNodeId
  )
}

/** Archive reads and changes over the Dev Runtime, outside the Dev view. */
export function createArchivedSessionsClient(runtime: DevRuntimeService): ArchivedSessionsClient {
  const scope = () => runtime.preferenceScope?.()

  // Each call is fenced to the scope it started in: a workspace switch mid-flight fails it.
  const fence = (): ArchiveOperationFence => {
    const started = scope()
    if (!started) throw new Error('Archived sessions need the local runtime.')
    return {
      fence: {
        context: { view: 'workspace', runtime, scope: started, revision: 0 },
        key: 'settings:archived-sessions',
        isCurrent: () => sameScope(scope(), started),
      },
      isOwnerCurrent: () => true,
    }
  }

  return {
    scope,
    list: async () => {
      await runtime.ready
      return listArchivedSessions(fence())
    },
    localProjectNames: async () => {
      const active = scope()
      if (!active || !runtime.projection) return new Map()
      const projection = await runtime.projection(active)
      return new Map(
        projection.projects
          .filter((project) => project.localName?.trim())
          .map((project) => [project.id, project.localName!])
      )
    },
    restore: async (item) => {
      await restoreArchivedSession(fence(), item)
      setRevision((value) => value + 1)
    },
    remove: async (item) => {
      try {
        await deleteArchivedSession(fence(), item)
      } finally {
        setRevision((value) => value + 1)
      }
    },
  }
}

function archivedTime(item: ArchivedSessionSummary): number {
  const value = Date.parse(item.archivedAt)
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
}

/** Newest first; a legacy row without a timestamp sorts last. */
function byArchivedAt(a: ArchivedSessionSummary, b: ArchivedSessionSummary): number {
  const newer = archivedTime(b) - archivedTime(a)
  return (Number.isNaN(newer) ? 0 : newer) || a.title.localeCompare(b.title)
}

/**
 * Groups the archive by project, filtered by a search over titles and project
 * names and by one project. Groups sort by name; sessions newest first.
 */
export function groupArchivedSessions(
  items: readonly ArchivedSessionSummary[],
  options: Readonly<{ query?: string; projectId?: string; names?: DevProjectNames }> = {}
): ArchivedSessionGroup[] {
  const query = options.query?.trim().toLocaleLowerCase() ?? ''
  const groups = new Map<string, ArchivedSessionSummary[]>()
  for (const item of items) {
    if (options.projectId && item.projectId !== options.projectId) continue
    const name = devProjectDisplayName(item.projectId, options.names)
    if (
      query &&
      !item.title.toLocaleLowerCase().includes(query) &&
      !name.toLocaleLowerCase().includes(query)
    )
      continue
    const group = groups.get(item.projectId)
    if (group) group.push(item)
    else groups.set(item.projectId, [item])
  }
  return [...groups]
    .map(([projectId, group]) => ({
      projectId,
      name: devProjectDisplayName(projectId, options.names),
      items: group.toSorted(byArchivedAt),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId))
}

/** The projects the archive holds, for the project filter. */
export function archivedSessionProjects(
  items: readonly ArchivedSessionSummary[],
  names?: DevProjectNames
): { id: string; name: string }[] {
  const ids = [...new Set(items.map((item) => item.projectId))]
  return ids
    .map((id) => ({ id, name: devProjectDisplayName(id, names) }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

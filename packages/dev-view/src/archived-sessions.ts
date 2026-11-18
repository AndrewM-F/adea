import { createSignal } from 'solid-js'
import type { Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_worktree_list } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from './browser/command-core'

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
  /** Each worktree's branch (archived worktrees too), keyed by worktree id. */
  branches(): Promise<ReadonlyMap<string, string>>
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
    branches: async () => {
      const active = scope()
      if (!active) return new Map()
      return readWorktreeBranches(runtime, active)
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

const WORKTREE_PAGE_LIMIT = 500
const WORKTREE_MAX_PAGES = 4

/** `refs/heads/feat/x` reads as `feat/x`; other refs stay as they are. */
export function shortBranchName(ref: string): string {
  return ref.replace(/^refs\/heads\//u, '')
}

/**
 * Every worktree's branch in the scope, live and archived, so an archived session can say which
 * branch it worked on. A refused or malformed page ends the read with what it has.
 */
async function readWorktreeBranches(
  runtime: DevRuntimeService,
  scope: Scope
): Promise<ReadonlyMap<string, string>> {
  const branches = new Map<string, string>()
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < WORKTREE_MAX_PAGES; page += 1) {
    const reply = await runtime.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_worktree_list, {
        scope,
        body: { limit: WORKTREE_PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
      })
    )
    const value = reply.ok ? (reply.value as { items?: unknown; nextCursor?: unknown }) : undefined
    if (!value || !Array.isArray(value.items)) break
    for (const item of value.items as Record<string, unknown>[]) {
      if (!item || typeof item.id !== 'string') continue
      const branch =
        typeof item.branchRef === 'string' && item.branchRef
          ? shortBranchName(item.branchRef)
          : typeof item.headRef === 'string' && item.headRef
            ? shortBranchName(item.headRef)
            : undefined
      if (branch) branches.set(item.id, branch)
    }
    const next = typeof value.nextCursor === 'string' ? value.nextCursor : undefined
    if (!next || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  return branches
}

/** How a session ended, in a word, or nothing for a session that simply stopped. */
export function archivedSessionOutcome(lifecycle: string | undefined): string | undefined {
  switch (lifecycle) {
    case 'completed':
      return 'Done'
    case 'failed':
      return 'Failed'
    case 'cancelled':
      return 'Stopped'
    default:
      return undefined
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
 * Groups the archive by project, filtered by a search over titles, project
 * names and branches, and by one project. Groups sort by name; sessions newest first.
 */
export function groupArchivedSessions(
  items: readonly ArchivedSessionSummary[],
  options: Readonly<{
    query?: string
    projectId?: string
    names?: DevProjectNames
    /** Worktree branches, so a search for a branch finds its sessions. */
    branches?: ReadonlyMap<string, string>
  }> = {}
): ArchivedSessionGroup[] {
  const query = options.query?.trim().toLocaleLowerCase() ?? ''
  const groups = new Map<string, ArchivedSessionSummary[]>()
  for (const item of items) {
    if (options.projectId && item.projectId !== options.projectId) continue
    const name = devProjectDisplayName(item.projectId, options.names)
    const branch = item.worktreeId ? options.branches?.get(item.worktreeId) : undefined
    if (
      query &&
      !item.title.toLocaleLowerCase().includes(query) &&
      !name.toLocaleLowerCase().includes(query) &&
      !branch?.toLocaleLowerCase().includes(query)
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

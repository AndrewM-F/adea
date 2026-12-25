import { matchesSearch } from '@adea-ai/ui/lib/text'
import { createSignal } from 'solid-js'
import type { RuntimeSessionWork, Scope } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import {
  devOperationMetadataFor_dev_session_get,
  devOperationMetadataFor_dev_worktree_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from './browser/command-core'

import { devProjectDisplayName, type DevProjectNames, type DevRuntimeService } from './platform'
import type { ArchivedSessionSummary } from './sidebar/archive-shelf-model'
import type { ArchiveOperationFence } from './utility-archive-operations'

export type { ArchivedSessionSummary } from './sidebar/archive-shelf-model'
/** The archive time as Settings shows it: the shelf's zone-keyed label. */
export { archiveTimeLabel as archiveTimeText } from './sidebar/archive-shelf-model'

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
  /**
   * What deleting `item` would take out of its own environment (a Sandbox session's guest work),
   * read before the delete is confirmed; undefined for a session with nothing of its own.
   */
  work(item: ArchivedSessionSummary): Promise<RuntimeSessionWork | undefined>
}>

// Settings and the Dev view share one runtime; a change made here reloads Dev's
// projection so a restored session shows up in the sidebar at once.
const [revision, setRevision] = createSignal(0)

/** Bumps whenever Settings restores or deletes an archived session. */
export const archivedSessionsRevision = revision

// The archive operations load on first use: the Dev view entry imports this module for its
// revision signal, and the operations stay out of its chunk (adea#364).
const archiveOperations = () => import('./utility-archive-operations')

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
      const operation = fence()
      const { listArchivedSessions } = await archiveOperations()
      return listArchivedSessions(operation)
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
      const operation = fence()
      const { restoreArchivedSession } = await archiveOperations()
      await restoreArchivedSession(operation, item)
      setRevision((value) => value + 1)
    },
    remove: async (item) => {
      try {
        const operation = fence()
        const { deleteArchivedSession } = await archiveOperations()
        await deleteArchivedSession(operation, item)
      } finally {
        setRevision((value) => value + 1)
      }
    },
    work: async (item) => {
      const active = scope()
      if (!active) return { state: 'unknown' }
      const reply = await runtime.execute(
        buildDevCommandFromMetadata(devOperationMetadataFor_dev_session_get, {
          scope: active,
          body: { runtimeSessionId: item.id, includeWork: true },
          resource: { kind: 'runtime_session', id: item.id, generation: item.generation ?? 1 },
        })
      )
      // A session that could not be read is unknown work: the confirmation says so.
      if (!reply.ok) return { state: 'unknown' }
      return (reply.value as { work?: RuntimeSessionWork } | null)?.work
    },
  }
}

const count = (value: number, word: string) => `${value} ${word}${value === 1 ? '' : 's'}`

/** Where a session's work lives, as the delete line names it. */
function environmentNoun(works: readonly RuntimeSessionWork[]): string {
  const kinds = new Set(works.map((work) => work.environment ?? 'sandbox'))
  if (kinds.size > 1) return 'their sandboxes and worktrees'
  return kinds.has('worktree') ? 'the worktree' : 'the sandbox'
}

/** The folders a delete saves work to, deduplicated, in the order read. */
export function archivedWorkFolders(works: readonly (RuntimeSessionWork | undefined)[]): string[] {
  const folders: string[] = []
  for (const work of works)
    if (work?.state === 'read' && work.savedTo && !folders.includes(work.savedTo))
      folders.push(work.savedTo)
  return folders
}

/** Whether a read found anything a delete would take. */
export function hasArchivedWork(work: RuntimeSessionWork | undefined): boolean {
  return work?.state === 'read' && work.uncommitted + work.untracked + work.commits > 0
}

/**
 * What a delete takes out of a sandbox or a worktree, in one line for its confirmation (#336 Q18,
 * Q32): uncommitted and untracked files and a sandbox's commits. ADEA saves them before the
 * sandbox or worktree goes, so the line names the folder. A worktree's branch stays, with its
 * commits, and so does the worktree a sandbox was started from. Undefined when nothing would be
 * taken or left behind.
 */
export function archivedWorkLine(
  works: readonly (RuntimeSessionWork | undefined)[]
): string | undefined {
  const unknown = works.filter((work): work is RuntimeSessionWork => work?.state === 'unknown')
  if (unknown.length > 0) {
    const where = environmentNoun(unknown).replace(/^the /, '')
    const plural = where.startsWith('their ')
    const noun = plural ? where.replace(/^their /, '') : where
    return plural
      ? `Some ${noun} can't be read, so their work can't be counted. ADEA keeps them until their work is saved.`
      : `Its ${noun} can't be read, so its work can't be counted. ADEA keeps the ${noun} until its work is saved.`
  }
  const read = works.filter(
    (work): work is Extract<RuntimeSessionWork, { state: 'read' }> => work?.state === 'read'
  )
  let uncommitted = 0
  let untracked = 0
  let commits = 0
  for (const work of read) {
    uncommitted += work.uncommitted
    untracked += work.untracked
    commits += work.commits
  }
  const parts = [
    ...(uncommitted ? [count(uncommitted, 'uncommitted file')] : []),
    ...(untracked ? [count(untracked, 'untracked file')] : []),
    ...(commits ? [count(commits, 'commit')] : []),
  ]
  const stays = keptWorktrees(read)
  if (parts.length === 0) return stays ? `This can't be undone. ${stays}` : undefined
  const list =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  const withWork = read.filter(hasArchivedWork)
  const folders = archivedWorkFolders(withWork)
  const saved =
    folders.length === 1
      ? `ADEA saves them to ${folders[0]} first.`
      : folders.length > 1
        ? `ADEA saves them first, each to its own folder in ${commonFolder(folders)}.`
        : 'ADEA saves them to its handoff folder first.'
  const branch = withWork.some((work) => work.environment === 'worktree')
    ? ' The branch and its commits stay.'
    : ''
  const names = namedFiles(withWork, uncommitted + untracked)
  return `Removes ${list} from ${environmentNoun(withWork)}${names ? `: ${names}` : ''}. ${saved}${branch}${stays ? ` ${stays}` : ''}`
}

/** Which worktrees the delete leaves behind, and where. */
function keptWorktrees(
  works: readonly Extract<RuntimeSessionWork, { state: 'read' }>[]
): string | undefined {
  const kept = [...new Set(works.flatMap((work) => work.keptAt ?? []))]
  if (kept.length === 0) return undefined
  return kept.length === 1
    ? `The worktree at ${kept[0]} stays.`
    : `${kept.length} worktrees stay in ${commonFolder(kept)}.`
}

/** How many files a delete's confirm names before it says how many more (#344 Q18). */
const NAMED_FILES_MAX = 5

/**
 * The files a delete takes, by name: up to five, then "and N more" of `total`. Empty when the
 * host named none (an older host answers counts only).
 */
function namedFiles(
  works: readonly Extract<RuntimeSessionWork, { state: 'read' }>[],
  total: number
): string {
  const files = [...new Set(works.flatMap((work) => work.files ?? []))]
  if (files.length === 0) return ''
  const shown = files.slice(0, NAMED_FILES_MAX)
  const more = Math.max(total, files.length) - shown.length
  if (more > 0) return `${shown.join(', ')} and ${more} more`
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
}

/** The deepest folder every path is inside of (the paths' shared leading segments). */
function commonFolder(paths: readonly string[]): string {
  const split = paths.map((path) => path.split(/([\\/])/))
  const first = split[0] ?? []
  let end = 0
  while (end < first.length - 1 && split.every((parts) => parts[end] === first[end])) end++
  // Stop on a whole segment: drop a trailing separator.
  return first
    .slice(0, end)
    .join('')
    .replace(/[\\/]+$/, '')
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

function sameArchivedItems(
  left: readonly ArchivedSessionSummary[],
  right: readonly ArchivedSessionSummary[]
): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * Groups the archive by project, filtered by a search over titles, project
 * names and branches, and by one project. Groups sort by name; sessions newest first. A group
 * whose name and sessions are unchanged from `previous` is returned as the same object, so a list
 * keyed on the groups keeps the rows of every group a search does not change.
 */
export function groupArchivedSessions(
  items: readonly ArchivedSessionSummary[],
  options: Readonly<{
    query?: string
    projectId?: string
    names?: DevProjectNames
    /** Worktree branches, so a search for a branch finds its sessions. */
    branches?: ReadonlyMap<string, string>
  }> = {},
  previous: readonly ArchivedSessionGroup[] = []
): ArchivedSessionGroup[] {
  const query = options.query ?? ''
  const groups = new Map<string, ArchivedSessionSummary[]>()
  for (const item of items) {
    if (options.projectId && item.projectId !== options.projectId) continue
    const name = devProjectDisplayName(item.projectId, options.names)
    // The branch its row shows: a Sandbox session names its own.
    const branch =
      item.branch ?? (item.worktreeId ? options.branches?.get(item.worktreeId) : undefined)
    if (
      !matchesSearch(item.title, query) &&
      !matchesSearch(name, query) &&
      !matchesSearch(branch ?? '', query)
    )
      continue
    const group = groups.get(item.projectId)
    if (group) group.push(item)
    else groups.set(item.projectId, [item])
  }
  const built = [...groups]
    .map(([projectId, group]) => ({
      projectId,
      name: devProjectDisplayName(projectId, options.names),
      items: group.toSorted(byArchivedAt),
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId))
  const before = new Map(previous.map((group) => [group.projectId, group]))
  return built.map((group) => {
    const kept = before.get(group.projectId)
    return kept && kept.name === group.name && sameArchivedItems(kept.items, group.items)
      ? kept
      : group
  })
}

/** `names`, and for a project they lack (it was removed) the folder its sessions worked in. */
export function archivedProjectNames(
  items: readonly ArchivedSessionSummary[],
  names: DevProjectNames
): DevProjectNames {
  const merged = new Map(names)
  for (const item of items)
    if (item.projectFolder && !merged.has(item.projectId))
      merged.set(item.projectId, item.projectFolder)
  return merged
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

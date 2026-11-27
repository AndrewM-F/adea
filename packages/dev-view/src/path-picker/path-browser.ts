/*
 * The folder typeahead every path field shares: the Add project palette and `PathPicker`. A typed
 * path that starts with `/` or `~/` (or a drive on Windows) lists its directory once through
 * `dev.project.browse`, and later keystrokes in that directory filter the cached names, as T3
 * Code's add-project palette does. The path rules are T3's (../sidebar/t3-browse-path.ts).
 *
 * Read-only and names only: listing a folder grants nothing.
 */
import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_project_browse } from '@adea-ai/types/dev-runtime-operation-metadata'
import { createEffect, createMemo, createSignal, untrack, type Accessor } from 'solid-js'

import type { DevRuntimeService } from '../platform'
import { buildDevCommandFromMetadata } from '../browser/command-core'
import {
  appendBrowsePathSegment,
  filterFilesystemBrowseEntries,
  getBrowseDirectoryPath,
  getFilesystemBrowsePath,
  getFilesystemBrowseTabCompletion,
  hasTrailingPathSeparator,
  type FilesystemBrowseEntry,
} from '../sidebar/t3-browse-path'

export type { FilesystemBrowseEntry } from '../sidebar/t3-browse-path'

/** One `dev.project.browse` answer: the listed directory's absolute path and its folders. */
export type PathBrowseListing = Readonly<{
  parentPath: string
  entries: readonly FilesystemBrowseEntry[]
}>

/** Lists the folders in one directory; rejects with the runtime's message when it cannot. */
export type PathBrowse = (directoryPath: string) => Promise<PathBrowseListing>

export type PathBrowseEntryState =
  | Readonly<{ status: 'loading' }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{ status: 'ready'; rows: readonly FilesystemBrowseEntry[]; parentPath: string }>

/** `dev.project.browse` over a runtime's execute, for hosts that hold one. */
export function pathBrowseFor(
  execute: (command: DevCommand) => Promise<DevReply>,
  scope: () => Scope | undefined
): PathBrowse {
  return async (directoryPath) => {
    const activeScope = scope()
    if (!activeScope) throw new Error('The runtime is unavailable.')
    const reply = await execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_project_browse, {
        scope: activeScope,
        body: { partialPath: directoryPath },
      })
    )
    if (!reply.ok) throw new Error(reply.error.message)
    const value = reply.value as Partial<PathBrowseListing> | undefined
    if (typeof value?.parentPath !== 'string' || !Array.isArray(value.entries))
      throw new Error('The runtime answered with something unexpected.')
    return { parentPath: value.parentPath, entries: value.entries }
  }
}

/** The browse a Dev Runtime service offers, in its preference scope; undefined without one. */
export function runtimePathBrowse(
  runtime: Pick<DevRuntimeService, 'execute' | 'preferenceScope'> | undefined
): PathBrowse | undefined {
  if (!runtime) return undefined
  return pathBrowseFor(
    (command) => runtime.execute(command),
    () => runtime.preferenceScope?.()
  )
}

const platform = () => (typeof navigator === 'undefined' ? '' : navigator.platform)

const failureMessage = (error: unknown) =>
  error instanceof Error && error.message ? error.message : 'The runtime is unavailable.'

/**
 * The browse state over a query: which directory it names, that directory's listing, the folders
 * matching the typed segment, and the absolute folder the query resolves to. Fetches when the
 * directory part of the query changes; a listing that failed is asked for again when the person
 * comes back to it.
 */
export function createPathBrowser(options: {
  query: Accessor<string>
  browse: Accessor<PathBrowse | undefined>
  /** False while the query is not a path (another view of the palette). */
  enabled?: Accessor<boolean>
}) {
  const [cache, setCache] = createSignal<ReadonlyMap<string, PathBrowseEntryState>>(new Map())
  const inflight = new Map<string, Promise<PathBrowseEntryState | undefined>>()

  const load = (directoryPath: string): Promise<PathBrowseEntryState | undefined> => {
    const browse = untrack(options.browse)
    const cached = untrack(cache).get(directoryPath)
    if (directoryPath === '' || !browse) return Promise.resolve(cached)
    if (cached && cached.status === 'ready') return Promise.resolve(cached)
    const pending = inflight.get(directoryPath)
    if (pending) return pending
    const put = (entry: PathBrowseEntryState) => {
      setCache((current) => new Map(current).set(directoryPath, entry))
      return entry
    }
    put({ status: 'loading' })
    const request = browse(directoryPath).then(
      (listing) => put({ status: 'ready', rows: listing.entries, parentPath: listing.parentPath }),
      (error: unknown) => put({ status: 'failed', message: failureMessage(error) })
    )
    inflight.set(directoryPath, request)
    void request.finally(() => inflight.delete(directoryPath))
    return request
  }

  const path = createMemo(() =>
    getFilesystemBrowsePath(
      options.query(),
      platform(),
      (options.enabled?.() ?? true) && Boolean(options.browse())
    )
  )
  const isBrowsing = () => path().isBrowsing
  const listing = createMemo(() => (isBrowsing() ? cache().get(path().directoryPath) : undefined))
  const matches = createMemo(() => {
    const current = listing()
    return filterFilesystemBrowseEntries(
      current?.status === 'ready' ? current.rows : [],
      path().filterQuery
    )
  })
  const directory = createMemo(() => (isBrowsing() ? path().directoryPath : undefined))
  createEffect(directory, (directoryPath) => {
    if (directoryPath !== undefined) void untrack(() => load(directoryPath))
  })

  /**
   * The absolute folder the query names: the listed directory itself for a trailing separator,
   * else the listed folder that matches the last segment. Undefined until the listing is in, and
   * for a folder that does not exist.
   */
  const resolved = (): string | undefined => {
    const current = listing()
    if (current?.status !== 'ready') return undefined
    if (hasTrailingPathSeparator(options.query())) return current.parentPath
    return matches().exactEntry?.fullPath
  }

  /** `resolved`, after waiting for the listing the query names (and listing the path itself
   *  when its last segment is not a folder in its directory's first page). */
  const resolve = async (): Promise<string | undefined> => {
    const query = untrack(options.query)
    const browsing = untrack(path)
    if (!browsing.isBrowsing) return undefined
    const state = await load(browsing.directoryPath)
    if (state?.status !== 'ready') return undefined
    if (hasTrailingPathSeparator(query)) return state.parentPath
    const exact = filterFilesystemBrowseEntries(state.rows, browsing.filterQuery).exactEntry
    if (exact) return exact.fullPath
    const inside = await load(
      `${query}${query.includes('\\') && !query.includes('/') ? '\\' : '/'}`
    )
    return inside?.status === 'ready' ? inside.parentPath : undefined
  }

  /** The query one step into `name`, a folder in the listed directory. */
  const into = (name: string) => appendBrowsePathSegment(untrack(options.query), name)
  /** The query one step up, or undefined at the root. */
  const up = () => untrack(path).parentPath ?? undefined

  /**
   * Shell-style Tab: the highlighted folder (or the only match) opens; several matches extend the
   * typed segment to their common prefix. Undefined when Tab has nothing to do.
   */
  const complete = (highlighted?: FilesystemBrowseEntry): string | undefined => {
    const completion = highlighted
      ? { name: highlighted.name, isComplete: true }
      : getFilesystemBrowseTabCompletion(untrack(matches).visibleEntries, untrack(path).filterQuery)
    if (!completion) return undefined
    return completion.isComplete
      ? into(completion.name)
      : `${getBrowseDirectoryPath(untrack(options.query))}${completion.name}`
  }

  return { cache, load, path, isBrowsing, listing, matches, resolved, resolve, into, up, complete }
}

export type PathBrowser = ReturnType<typeof createPathBrowser>

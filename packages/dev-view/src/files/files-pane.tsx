/*
 * Files pane (#399): virtualization-friendly lazy tree over `dev.files.list`,
 * client-side filter with quick-open ranking, git modified markers from
 * `dev.git.status`, create/delete with explicit confirmation, rename with a
 * plan/commit overwrite path, and recursive delete/copy of directories
 * through their dry-run plan summaries (#399 residue). Selecting a file
 * hands a WorkspacePath + identity to the central editor surface.
 */
import { isImeComposing } from '../terminal/pane-keys'
import { matchShortcut } from '../shortcuts'
import type { FileEntry, Scope } from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Copy, ExternalLink, FilePlus, Pencil, Trash2, RefreshCw, Search } from '@lucide/solid'
import { For, Show, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { AtSign, Columns2, CopyPlus, Ellipsis, FolderPlus, X } from '@lucide/solid'

import type { DevGitStatusInvalidated, DevRuntimeService } from '../platform'
import { createDebouncedRefresh, createLatest } from '../polling'
import {
  createQuickOpenIndex,
  flattenPaths,
  ancestorsOf,
  createTargetFolder,
  entryNameProblem,
  findNode,
  indexNodes,
  markerMap,
  mergeListing,
  parseQuickOpenQuery,
  replaceDirectoryListing,
  tintMap,
  visibleRows,
  withRecentFirst,
  type FileTreeNode,
  type ModificationMarker,
  type VisibleRow,
} from './files-model'
import { filesPreferences, subscribeFilesPreferences } from './files-preferences'
import { RowGeometry, rowWindow } from './row-window'
import {
  CONTENT_SEARCH_LIMIT,
  contentSearchBody,
  contentSearchRows,
  matchLabel,
  matchSummary,
  previewSegments,
  searchQuery,
  type ContentSearchRow,
} from './search-model'
import {
  cacheStatus,
  emptyStatusCache,
  invalidateStatus,
  refenceStatusCache,
  type StatusCacheSnapshot,
} from './status-cache'
import { executeOperation, fileErrorText, type WorktreeContext } from './worktree-context'
import { createWorktreePaneContext } from './worktree-pane-context'
import { FileTypeIcon } from '../file-icons/file-icon'
import './files-pane.css'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  Tree,
  TreeRow,
  TreeRowActions,
  type TreeItemDescriptor,
} from '@adea-ai/ui/components/composites/tree'
import { VirtualWindow } from '@adea-ai/ui/components/layout/virtual-window'
import { OverlayScrollbar } from './overlay-scrollbar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import { AGENT_PATH_DRAG_TYPE, agentPathMention } from '../insert-text'
import { isMacPlatform } from '../keyboard'
import { shortcutAria, shortcutTooltip } from '../shortcut-tooltip'

/**
 * The host's way to open a file outside the app (desktop only). `openerFor` names the editor to
 * use for a file, or undefined to hand it to the system's default app for that file type.
 */
export type FilesExternalOpen = Readonly<{
  openerFor(relativePath: string): Readonly<{ id: string; label: string }> | undefined
}>

export type FilesPaneProps = Readonly<{
  runtime: DevRuntimeService
  /** File-tree mutations are unavailable on this host. File selection still works. */
  manageEntries?: boolean
  /** A single preview surface cannot open a second editor beside itself. */
  splitEditor?: boolean
  /** Offers "Open externally" on each file row; absent on the web, which cannot open a local file. */
  externalOpen?: FilesExternalOpen
  /**
   * The selected session's worktree. Resolved in preference to "the first
   * ready worktree on the node", which showed and acted on the wrong worktree
   * whenever a node had more than one.
   */
  worktreeId?: string
  /** A session or project is selected: its worktree is the only one to show, none known shows none. */
  sessionScoped?: boolean
  /** The selected project has no checkout, as a folder that is no Git repository has none. */
  projectWithoutCheckout?: boolean
  /**
   * The open file's worktree-relative path, when it belongs to this pane's
   * worktree. The tree marks that row with the shared selected-row
   * affordance, so the opened file stays identifiable after focus moves to
   * the editor leaf.
   */
  openPath?: string
  /**
   * A folder to reveal and expand, worktree-relative ('' is the root): the focused terminal's
   * working directory, so the tree follows a `cd`.
   */
  followFolder?: string
  /** Raised when the user opens a file; the central editor leaf consumes it. */
  onOpenFile?: (file: FilesOpenRequest) => void
  /** A file or folder has a new name: the editors that show it follow. */
  onRenamed?: (rename: Readonly<{ worktreeId: string; from: string; to: string }>) => void
  /** Files opened recently in this worktree, newest first: quick open lists them first. */
  recentPaths?: readonly string[]
  /** Hands the host a way to open quick open (Cmd/Ctrl+P from anywhere in the Dev view). */
  registerQuickOpen?: (open: () => void) => () => void
  /**
   * Mentions a path to the session's agent (the chat in front, else the focused terminal) and
   * says whether one took it. Absent, rows offer no "Add to agent".
   */
  onAddToAgent?: (relativePath: string) => boolean
}>

/** The menu parts a row's actions render with: the row's More menu, or the tree's right-click menu. */
type RowMenuParts = Readonly<{
  Item: typeof DropdownMenuItem | typeof ContextMenuItem
  Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator
}>

/**
 * A file to open in the editor. `pin` keeps its tab (a double click, quick open, a new file);
 * without it the file opens in the preview tab the next file replaces. `line` and `column`
 * (1-based) put the cursor on a search hit or a `path:line` quick-open query.
 */
export type FilesOpenRequest = Readonly<{
  worktreeId: string
  generation: number
  relativePath: string
  identity: FileEntry['identity']
  rootIdentity: WorktreeContext['rootIdentity']
  pin?: boolean
  line?: number
  column?: number
  /** Open in a new editor pane beside the current one ("Open to the side"). */
  side?: boolean
}>

/** The refusals that mean this host cannot search the whole worktree at all. */
const FIND_UNSUPPORTED = new Set([
  'capability_unavailable',
  'capability_denied',
  'unsupported_capability',
  'unsupported_version',
])
/** The page the quick-open box asks the host for (`dev.files.find`). */
const FIND_LIMIT = 50
const FIND_DEBOUNCE_MS = 120

const LIST_PAGE = 500
/** The inline new-entry row's id: no real path contains a NUL. */
const PENDING_ROW_ID = '\u0000new'

/** Coalesces a burst of `git.statusInvalidated` pushes into one status read. */
const PUSH_INVALIDATION_DEBOUNCE_MS = 150
/** A burst of pushes (a checkout touches many paths) re-lists the open folders once, after it settles. */
const RELIST_DEBOUNCE_MS = 250
/** Open folders re-listed at once: each one is a `dev.files.list` round trip. */
const RELIST_CONCURRENCY = 4
/** How long a tab or project switch keeps the previous tree, dimmed, while the next one lists. */
const SWITCH_HOLD_MS = 600

const EMPTY_MARKERS: ReadonlyMap<string, ModificationMarker> = new Map()

const depthOf = (relativePath: string): number => relativePath.split('/').length

/** Runs `task` for every item with at most `limit` in flight. Tasks must not reject. */
async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next] as T
        next += 1
        await task(item)
      }
    })
  )
}

const pathIn = (context: WorktreeContext, relativePath: string) => ({
  worktreeId: context.worktreeId,
  rootIdentity: context.rootIdentity,
  relativePath,
})
const rootTarget = (context: WorktreeContext) => ({
  kind: 'workspace_root' as const,
  id: context.worktreeId,
  generation: context.generation,
})

type MutationPlanSummary = {
  id: string
  digest: string
  operation: string
  steps: readonly { id: string; kind: string; targetId: string; dependsOn: readonly string[] }[]
}

/** A planned destructive tree mutation awaiting its explicit confirmed
 *  commit: the dry-run summary is shown before the second click. */
type PendingTreePlan = {
  planId: string
  digest: string
  commitOperation: 'dev.files.deleteTreeCommit' | 'dev.files.copyTreeCommit'
  summary: string
}

export function FilesPane(props: FilesPaneProps): JSX.Element {
  const scope = () => props.runtime.preferenceScope?.()
  const [nodes, setNodes] = createSignal<readonly FileTreeNode[]>([])
  const nodeIndex = createMemo(() => indexNodes(nodes()))
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = createSignal('')
  // Content search is a separate result set from the listing filter: the
  // filter narrows what is already loaded, this asks the host's ripgrep.
  const [contentRows, setContentRows] = createSignal<readonly ContentSearchRow[]>([])
  const [contentTruncated, setContentTruncated] = createSignal(false)
  const [contentFailed, setContentFailed] = createSignal<string | undefined>(undefined)
  const [contentQuery, setContentQuery] = createSignal('')
  const [contentSearching, setContentSearching] = createSignal(false)
  // Only the newest search publishes, and none after the worktree changed.
  const contentSearch = createLatest()
  // Windowed rendering (#677): the tree renders a slice of its flattened rows,
  // so what is on screen decides what exists in the DOM.
  const [scrollTop, setScrollTop] = createSignal(0)
  const [viewportHeight, setViewportHeight] = createSignal(0)
  const [wantedRowId, setActiveRowId] = createSignal<string | null>(null)
  // The tree makes its first row active by itself; this is the row the person or the pane picked.
  let pickedRowId: string | null = null
  const pickRow = (id: string | null) => {
    pickedRowId = id
    setActiveRowId(id)
  }
  let treeElement: HTMLDivElement | undefined
  // The same element as a signal, for the overlay scrollbar.
  const [treeScroller, setTreeScroller] = createSignal<HTMLDivElement>()
  // Marker cache: the files pane follows the same watcher-lane honesty
  // contract as the source-control pane (#399 residue) — invalidation and
  // failed refreshes clear the markers (undefined is the honest state, never
  // stale badges labeled fresh), and only a successful `dev.git.status`
  // dispatch through the capability-checked gate repopulates them.
  const [markerCache, setMarkerCache] = createSignal<
    StatusCacheSnapshot<ReadonlyMap<string, ModificationMarker>>
  >(emptyStatusCache(0))
  const markers = (): ReadonlyMap<string, ModificationMarker> =>
    markerCache().value ?? EMPTY_MARKERS
  // Changed files tint their names, and folders the strongest change below them.
  const tints = createMemo(() => tintMap(markers()))
  const [notice, setNoticeText] = createSignal<string | undefined>()
  const [noticeTone, setNoticeTone] = createSignal<'info' | 'error'>('error')
  const setNotice = (text: string | undefined) => {
    setNoticeTone('error')
    setNoticeText(text)
  }
  /** A question that waits for its Confirm button: nothing went wrong. */
  const ask = (question: string) => {
    setNoticeTone('info')
    setNoticeText(question)
  }
  const [statusTruncated, setStatusTruncated] = createSignal(false)
  const [confirmDelete, setConfirmDelete] = createSignal<string | undefined>()
  // Inline create (Zed and Terax): an input row appears inside the folder the new entry goes to.
  const [creating, setCreating] = createSignal<
    Readonly<{ folder: string; kind: 'file' | 'directory' }> | undefined
  >()
  const [newName, setNewName] = createSignal('')
  // Folders whose listing this pane holds, so a change on disk re-lists exactly those.
  const listed = new Set<string>()
  // Rename flow (#399 residue): plain rename first; a named-collision
  // refusal arms the explicit plan/commit overwrite confirm.
  const [renaming, setRenaming] = createSignal<string | undefined>()
  const [renameValue, setRenameValue] = createSignal('')
  const [overwriteTarget, setOverwriteTarget] = createSignal<string | undefined>()
  // A planned tree mutation awaiting its explicit confirmed commit.
  const [pendingTree, setPendingTree] = createSignal<PendingTreePlan | undefined>()

  // Latest-wins guard: a marker read that a newer one superseded (a refresh, a
  // burst of push invalidations) publishes nothing. Unmount retires it too.
  const markerRead = createLatest()
  // A burst of `git.statusInvalidated` pushes (a checkout touches many paths)
  // is one marker read, held while the window is hidden.
  const scheduleMarkerRefresh = createDebouncedRefresh(
    () => refreshMarkers(),
    PUSH_INVALIDATION_DEBOUNCE_MS
  )
  // The re-list a push asks for waits for the burst to settle (trailing), like the marker read.
  const scheduleRelist = createDebouncedRefresh(() => relistLoaded(), RELIST_DEBOUNCE_MS)
  // The directories the pushes since the last re-list pass said changed, or `all`. A pass
  // re-lists only the open folders among them (#359).
  let relistChanged: Set<string> | 'all' = new Set()
  function noteRelist(directories: DevGitStatusInvalidated['directories']): void {
    if (relistChanged === 'all') return
    if (directories === undefined || directories === 'all') relistChanged = 'all'
    else for (const directory of directories) relistChanged.add(directory)
  }

  /**
   * A switch to another tab or project keeps the previous tree on screen, dimmed and inert, until
   * the next one lists (or SWITCH_HOLD_MS passes), so the sidebar crossfades instead of blinking
   * to an empty state and back. The held rows are never acted on.
   */
  const [switching, setSwitching] = createSignal(false)
  let switchTimer: ReturnType<typeof setTimeout> | undefined
  const endSwitch = (clear: boolean) => {
    if (switchTimer !== undefined) clearTimeout(switchTimer)
    switchTimer = undefined
    if (clear && untrack(switching)) {
      setNodes([])
      setExpanded(new Set<string>())
    }
    setSwitching(false)
  }
  onCleanup(() => {
    if (switchTimer !== undefined) clearTimeout(switchTimer)
  })

  // The context whose tree is listed. Revealing waits for it: a reveal made while the first
  // listing is still out would be overwritten when that listing lands.
  const [shownContext, setShownContext] = createSignal<WorktreeContext | undefined>()
  // The context follows the selected session's worktree; the pane stays
  // mounted across a session switch and a change first clears what it holds.
  const { worktree, refresh: reloadContext } = createWorktreePaneContext({
    runtime: props.runtime,
    worktreeId: () => props.worktreeId,
    strict: () => props.sessionScoped === true,
    reset: resetForWorktree,
    onMissing: () => {
      endSwitch(false)
      setShownContext(undefined)
      setNodes([])
    },
    onInvalidate: (event) => {
      scheduleMarkerRefresh()
      noteRelist(event.directories)
      scheduleRelist()
    },
    onError: (reply, worktreeId) => {
      endSwitch(false)
      setShownContext(undefined)
      setNodes([])
      if (worktreeId !== undefined) setNotice(fileErrorText(reply))
    },
    load: async (context, isLatest, previous) => {
      // A re-resolved context whose generation moved is a re-fence: old
      // markers die with their generation before the refresh re-proves.
      setMarkerCache((current) => refenceStatusCache(current, context.generation))
      // A refresh of the same worktree keeps the folders the person opened.
      const keep: ReadonlySet<string> =
        previous?.worktreeId === context.worktreeId ? expanded() : new Set<string>()
      const [tree] = await Promise.all([listTree(context, keep), refreshMarkers(context)])
      if (!isLatest()) return
      // What this load listed is what Refresh re-lists: the root and every open folder. Before,
      // only folders opened afterwards counted, so Refresh never re-read the root, and a file
      // made where no watcher reports it (a sandbox's guest, #336 Q08) never showed up.
      listed.clear()
      listed.add('')
      for (const folder of tree.expanded) listed.add(folder)
      setNodes(tree.nodes)
      setExpanded(tree.expanded)
      endSwitch(false)
      setShownContext(context)
    },
  })
  // Turning hidden and ignored files on or off in Settings re-lists the tree under the new choice.
  let listedHidden = filesPreferences().showHidden
  onCleanup(
    subscribeFilesPreferences(() => {
      const shown = filesPreferences().showHidden
      if (shown === listedHidden) return
      listedHidden = shown
      void refresh()
    })
  )

  /** Drops everything that belonged to the previous worktree. */
  function resetForWorktree(): void {
    // A marker read still in flight for the previous worktree must publish
    // nothing: under a shared generation it would survive the next re-fence.
    markerRead.invalidate()
    setShownContext(undefined)
    listed.clear()
    relistChanged = new Set()
    if (untrack(nodes).length > 0) {
      setSwitching(true)
      if (switchTimer !== undefined) clearTimeout(switchTimer)
      switchTimer = setTimeout(() => endSwitch(true), SWITCH_HOLD_MS)
    } else {
      setNodes([])
      setExpanded(new Set<string>())
    }
    setMarkerCache(emptyStatusCache<ReadonlyMap<string, ModificationMarker>>(0))
    setStatusTruncated(false)
    setNotice(undefined)
    setConfirmDelete(undefined)
    setCreating(undefined)
    setNewName('')
    setRenaming(undefined)
    setOverwriteTarget(undefined)
    setPendingTree(undefined)
    setFound(undefined)
    contentSearch.invalidate()
    setContentSearching(false)
    setContentRows([])
    setContentTruncated(false)
    setContentFailed(undefined)
    setContentQuery('')
    pickRow(null)
  }

  const exec = <T = unknown,>(
    context: WorktreeContext,
    activeScope: Scope,
    operation: Parameters<typeof executeOperation>[2],
    body: Record<string, unknown>
  ) => executeOperation<T>(props.runtime, activeScope, operation, body, rootTarget(context))

  /** One folder's complete listing, every page of it. */
  async function listDirectory(
    context: WorktreeContext,
    relativePath: string
  ): Promise<readonly FileEntry[] | undefined> {
    const activeScope = scope()
    if (!activeScope) return undefined
    const entries: FileEntry[] = []
    let cursor: string | undefined
    do {
      const page: { items: readonly FileEntry[]; nextCursor?: string } = await exec(
        context,
        activeScope,
        'dev.files.list',
        {
          worktreeId: context.worktreeId,
          path: pathIn(context, relativePath.length === 0 ? '.' : relativePath),
          limit: LIST_PAGE,
          ...(cursor !== undefined ? { cursor } : {}),
          // Dotfiles and what Git ignores are listed unless the person turned that off in Settings.
          ...(filesPreferences().showHidden ? {} : { includeHidden: false }),
        }
      )
      // Git's own bookkeeping folder (or, in a session worktree, its one-line pointer file) is
      // not something to browse or edit from here; it would only invite a stray edit.
      for (const entry of page.items)
        if (entry.path.relativePath.split('/').at(-1) !== '.git') entries.push(entry)
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return entries
  }

  async function loadDirectory(context: WorktreeContext, relativePath: string): Promise<void> {
    const entries = await listDirectory(context, relativePath)
    if (!entries || worktree() !== context) return
    listed.add(relativePath)
    setNodes((current) => replaceDirectoryListing(current, relativePath, entries))
  }

  // Re-lists the folders the pane holds that the pushes named as changed (every one when a push
  // said `all`), parents first, keeping what is expanded. One pass at a time: a burst of changes
  // during a pass runs one more pass after it, not one per change.
  let relisting: Promise<void> | undefined
  let relistAgain = false
  async function relistLoaded(everything = false): Promise<void> {
    if (everything) relistChanged = 'all'
    if (relisting) {
      relistAgain = true
      return relisting
    }
    relisting = (async () => {
      do {
        relistAgain = false
        const context = worktree()
        if (!context) return
        const changed = relistChanged
        relistChanged = new Set()
        // Folders by depth, the root first. A folder's existence is decided by its parent's listing,
        // so the folders of one depth are re-listed together, up to RELIST_CONCURRENCY at a time.
        const byDepth = new Map<number, string[]>()
        for (const folder of listed) {
          if (changed !== 'all' && !changed.has(folder)) continue
          const depth = folder === '' ? 0 : depthOf(folder)
          const atDepth = byDepth.get(depth)
          if (atDepth) atDepth.push(folder)
          else byDepth.set(depth, [folder])
        }
        for (const depth of [...byDepth.keys()].toSorted((left, right) => left - right)) {
          const folders = (byDepth.get(depth) ?? []).filter((folder) => {
            // Gone with a parent that was re-listed first. The current tree is asked directly, so the
            // pass never builds an index of the whole tree per folder.
            if (folder === '' || findNode(nodes(), folder) !== undefined) return true
            listed.delete(folder)
            return false
          })
          await forEachLimited(folders, RELIST_CONCURRENCY, async (folder) => {
            try {
              await loadDirectory(context, folder)
            } catch {
              // Still held, and read again with the next push: one slow or refused listing must
              // not stop the folder from following the disk.
              if (worktree() === context && relistChanged !== 'all') relistChanged.add(folder)
            }
          })
        }
        // Folders that disappeared stop being expanded, so recreating one starts it closed, and
        // stop being held (one renamed away was not named itself). The pass's one index of the
        // tree is read here, after the last listing.
        const index = nodeIndex()
        for (const folder of listed) if (folder !== '' && !index.has(folder)) listed.delete(folder)
        setExpanded((current) => {
          const kept = [...current].filter((path) => index.has(path))
          return kept.length === current.size ? current : new Set(kept)
        })
      } while (relistAgain)
    })()
    try {
      await relisting
    } finally {
      relisting = undefined
    }
  }

  /** After a create, rename, copy or delete: the folder it happened in, re-listed. */
  async function relistFolderOf(relativePath: string): Promise<void> {
    const context = worktree()
    if (!context) return
    const end = relativePath.lastIndexOf('/')
    await loadDirectory(context, end === -1 ? '' : relativePath.slice(0, end))
    void refreshMarkers()
  }

  /**
   * The root listing plus every still-expanded folder, built off-screen and
   * published once: a refresh re-reads what is open (so a create, rename or
   * delete shows up) without collapsing the tree or flashing it empty. A
   * folder that no longer lists (deleted, renamed) or whose parent is closed
   * drops out of the expanded set.
   */
  async function listTree(
    context: WorktreeContext,
    keep: ReadonlySet<string>
  ): Promise<{ nodes: readonly FileTreeNode[]; expanded: ReadonlySet<string> }> {
    const reachable = [...keep].filter((path) => {
      for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
        if (!keep.has(path.slice(0, at))) return false
      }
      return true
    })
    const [root, ...listings] = await Promise.all([
      listDirectory(context, ''),
      ...reachable.map((path) =>
        listDirectory(context, path).catch((): readonly FileEntry[] | undefined => undefined)
      ),
    ])
    let tree = mergeListing([], root ?? [])
    const open = new Set<string>()
    const order = reachable
      .map((path, at) => ({ path, entries: listings[at] }))
      .toSorted((left, right) => depthOf(left.path) - depthOf(right.path))
    for (const { path, entries } of order) {
      const parent = path.lastIndexOf('/')
      // A folder whose parent did not list (or is gone) is not reachable any more.
      if (!entries || (parent !== -1 && !open.has(path.slice(0, parent)))) continue
      if (!findNode(tree, path)) continue
      tree = mergeListing(tree, entries)
      open.add(path)
    }
    return { nodes: tree, expanded: open }
  }

  async function refreshMarkers(context = worktree()): Promise<void> {
    const activeScope = scope()
    if (!context || !activeScope) return
    const isLatest = markerRead.begin()
    try {
      const status = await executeOperation<{
        entries: readonly {
          path: { relativePath: string }
          staged: string
          unstaged: string
          untracked: boolean
        }[]
      }>(
        props.runtime,
        activeScope,
        'dev.git.status',
        { worktreeId: context.worktreeId, limit: GIT_STATUS_LIMIT },
        { kind: 'worktree', id: context.worktreeId, generation: context.generation }
      )
      if (!isLatest() || worktree()?.worktreeId !== context.worktreeId) return
      setMarkerCache(cacheStatus(markerMap(status.entries), context.generation))
      // `dev.git.status` has no cursor and the provider slices at `limit`, so
      // a worktree with more changed paths than that is silently partial: the
      // pane listed a subset and the tree dropped modification badges past it
      // with nothing said. Content search already states this, so say it here
      // too rather than presenting a partial set as the whole one.
      setStatusTruncated(status.entries.length >= GIT_STATUS_LIMIT)
    } catch {
      if (!isLatest() || worktree()?.worktreeId !== context.worktreeId) return
      // Read-only pane, honest cache: a failed read publishes nothing — the
      // markers clear (a miss is a miss), never stale badges labeled fresh.
      setMarkerCache(invalidateStatus)
    }
  }

  async function toggleDirectory(node: FileTreeNode): Promise<void> {
    const context = worktree()
    if (!context) return
    if (expanded().has(node.relativePath)) {
      const next = new Set(expanded())
      next.delete(node.relativePath)
      setExpanded(next)
      return
    }
    if (!listed.has(node.relativePath)) {
      try {
        await loadDirectory(context, node.relativePath)
      } catch (reply) {
        setNotice(fileErrorText(reply))
      }
    }
    if (worktree() !== context) return
    const next = new Set(expanded())
    next.add(node.relativePath)
    setExpanded(next)
  }

  /**
   * Re-resolves the context and re-reads the tree and its markers in one
   * load (the resource above). Open folders stay open.
   */
  async function refresh(): Promise<void> {
    setNotice(undefined)
    await reloadContext()
  }

  /** The Refresh button: re-list what is on screen, keeping folders open. */
  async function refreshInPlace(): Promise<void> {
    // Nothing is on screen when the project could not be loaded: load it again.
    if (!worktree()) return refresh()
    setNotice(undefined)
    await Promise.all([relistLoaded(true), refreshMarkers()])
  }

  async function searchContents(value: string): Promise<void> {
    const wanted = searchQuery(value)
    const context = worktree()
    const activeScope = scope()
    const isLatest = contentSearch.begin()
    if (wanted === undefined || !context || !activeScope) {
      setContentSearching(false)
      setContentRows([])
      setContentTruncated(false)
      setContentFailed(undefined)
      setContentQuery('')
      return
    }
    setContentQuery(wanted)
    setContentFailed(undefined)
    setContentSearching(true)
    try {
      const page = await executeOperation<{
        items: readonly Parameters<typeof contentSearchRows>[0][number][]
        nextCursor?: string
        partial?: string
      }>(
        props.runtime,
        activeScope,
        'dev.files.search',
        contentSearchBody(context.worktreeId, wanted),
        rootTarget(context)
      )
      if (!isLatest()) return
      setContentSearching(false)
      setContentRows(contentSearchRows(page.items))
      setContentTruncated(page.nextCursor !== undefined || page.partial !== undefined)
    } catch (error) {
      if (!isLatest()) return
      setContentSearching(false)
      // A refused search (no ripgrep on the node, a worktree that moved) says
      // what happened instead of looking like an empty result.
      setContentRows([])
      setContentTruncated(false)
      setContentFailed(fileErrorText(error))
    }
  }

  function openFile(
    node: FileTreeNode,
    options: Readonly<{ pin?: boolean; line?: number; column?: number; side?: boolean }> = {}
  ): void {
    const context = worktree()
    if (!context || !node.identity || !props.onOpenFile) return
    props.onOpenFile({
      worktreeId: context.worktreeId,
      generation: context.generation,
      relativePath: node.relativePath,
      identity: node.identity,
      rootIdentity: context.rootIdentity,
      ...options,
    })
  }

  /** Hands one file to its editor, or to the system default app when no editor is chosen for it. */
  async function openExternally(node: FileTreeNode): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope || !node.identity || !props.externalOpen) return
    const opener = props.externalOpen.openerFor(node.relativePath)
    try {
      await exec(context, activeScope, 'dev.files.openExternal', {
        worktreeId: context.worktreeId,
        path: pathIn(context, node.relativePath),
        expectedIdentity: node.identity,
        ...(opener ? { applicationId: opener.id } : {}),
      })
      setNotice(undefined)
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  let createOpener: HTMLElement | null = null

  /** Opens the inline name row inside the folder a new entry goes to: the picked folder, or the
   *  folder of the picked file, or the root. */
  async function beginCreate(
    kind: 'file' | 'directory',
    at: FileTreeNode | 'root' | undefined = undefined
  ): Promise<void> {
    const context = worktree()
    if (!context) return
    setNotice(undefined)
    const opener = document.activeElement
    createOpener = opener?.closest('.dev-files__toolbar') ? (opener as HTMLElement) : null
    const folder = createTargetFolder(
      at === 'root'
        ? undefined
        : (at ?? (pickedRowId === null ? undefined : nodeIndex().get(pickedRowId)))
    )
    if (folder !== '' && !expanded().has(folder)) {
      const node = nodeIndex().get(folder)
      if (node) await toggleDirectory(node)
    }
    setNewName('')
    setCreating({ folder, kind })
  }

  function cancelCreate(): void {
    setCreating(undefined)
    setNewName('')
  }

  /** Escape in the name row goes back to the toolbar button that opened it, else to the row. */
  function returnFromCreate(): void {
    if (createOpener?.isConnected) createOpener.focus()
    else focusRow(activeRowId() ?? undefined)
  }

  async function commitCreate(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const target = creating()
    const name = newName().trim()
    if (!context || !activeScope || !target) return
    const problem = entryNameProblem(name)
    if (problem) {
      setNotice(problem)
      return
    }
    const relativePath = target.folder === '' ? name : `${target.folder}/${name}`
    try {
      const entry = await exec<FileEntry>(context, activeScope, 'dev.files.create', {
        worktreeId: context.worktreeId,
        path: pathIn(context, relativePath),
        kind: target.kind,
        ...(target.kind === 'file' ? { content: new TextEncoder().encode('') } : {}),
        failIfExists: true,
      })
      cancelCreate()
      setNotice(undefined)
      await relistFolderOf(relativePath)
      pickRow(relativePath)
      if (treeOwnsFocus()) focusRow(relativePath)
      // A new file opens to be written, in a tab that stays (Zed's auto_open.on_create), also one
      // the tree leaves out: a dotfile while hidden files are off.
      if (target.kind === 'file' && worktree()?.worktreeId === context.worktreeId)
        openFile(
          { name, relativePath, kind: 'file', identity: entry.identity, children: [] },
          { pin: true }
        )
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  async function deleteFile(node: FileTreeNode): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope || !node.identity) return
    if (node.kind === 'directory') {
      await planTreeDelete(node)
      return
    }
    if (confirmDelete() !== node.relativePath) {
      setConfirmDelete(node.relativePath)
      focusConfirm()
      return
    }
    setConfirmDelete(undefined)
    // The confirming button goes with the first press's state: its row keeps the focus meanwhile.
    focusRow(node.relativePath)
    // Asked now: the watcher may drop the row before the delete answers.
    const beside = rowBeside(node.relativePath)
    try {
      await exec(context, activeScope, 'dev.files.delete', {
        worktreeId: context.worktreeId,
        path: pathIn(context, node.relativePath),
        expectedIdentity: node.identity,
        confirmationId: `files-delete-${node.relativePath}`,
      })
      await relistFolderOf(node.relativePath)
      if (beside !== undefined) returnToRow(beside)
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  // ── Keyboard focus across a row's changes ─────────────────────────────────

  /** Whether focus is on a row or its buttons, or fell to the page when the control that held it was
   *  removed. A name field opened since keeps it. */
  function treeOwnsFocus(): boolean {
    const focused = document.activeElement
    if (focused === null || focused === document.body) return true
    return treeElement?.contains(focused) === true && !(focused instanceof HTMLInputElement)
  }

  /** Makes a row the current one and focuses it once it is mounted. */
  function focusRow(id: string | undefined): void {
    if (id === undefined) return
    setUserFocusedRow(true)
    setActiveRowId(id)
    // A macrotask: the row a re-listing adds, or the field this replaces, settles first.
    setTimeout(() => {
      if (treeOwnsFocus())
        treeElement?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`)?.focus()
    }, 0)
  }

  /** Moves to the armed row's Confirm button, which also says what a second press does. */
  function focusConfirm(): void {
    setTimeout(() => {
      if (treeOwnsFocus()) treeElement?.querySelector<HTMLElement>('[data-files-confirm]')?.focus()
    }, 0)
  }

  /** The row to stand on once `id` is gone: the next one outside it, else the one before it. */
  function rowBeside(id: string): string | undefined {
    const ids = rows()
      .map((row) => row.node.relativePath)
      .filter((path) => path !== PENDING_ROW_ID)
    const at = ids.indexOf(id)
    return ids.slice(at + 1).find((path) => !path.startsWith(`${id}/`)) ?? ids[at - 1]
  }

  // ── Rename (#399 residue) ─────────────────────────────────────────────────

  function beginRename(node: FileTreeNode): void {
    setNotice(undefined)
    setOverwriteTarget(undefined)
    setRenaming(node.relativePath)
    setRenameValue(node.name)
  }

  /** Hands the keys back to a row whose name field just closed. */
  function returnToRow(id: string): void {
    pickRow(id)
    queueMicrotask(() =>
      treeElement?.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`)?.focus()
    )
  }

  function cancelRename(id: string): void {
    setRenaming(undefined)
    setOverwriteTarget(undefined)
    returnToRow(id)
  }

  /** Plain rename first: fail-if-exists, so a collision is refused with the
   *  destination named — that refusal arms the explicit overwrite confirm. */
  async function submitRename(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const from = renaming()
    const name = renameValue().trim()
    if (!context || !activeScope || !from || name.length === 0) return
    const problem = entryNameProblem(name)
    if (problem) {
      setNotice(problem)
      return
    }
    const parent = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : ''
    const to = `${parent}${name}`
    if (to === from) {
      setRenaming(undefined)
      return
    }
    try {
      await exec(context, activeScope, 'dev.files.rename', {
        worktreeId: context.worktreeId,
        from: pathIn(context, from),
        to: pathIn(context, to),
        expectedIdentity: nodeIndex().get(from)?.identity,
        failIfExists: true,
      })
      props.onRenamed?.({ worktreeId: context.worktreeId, from, to })
      await relistFolderOf(to)
      returnToRow(to)
    } catch (reply) {
      const code = (reply as { error?: { code?: string } })?.error?.code
      if (code === 'path_collision') {
        setOverwriteTarget(to)
        ask(`${to} already exists — overwrite it? This replaces the destination file.`)
        return
      }
      setNotice(fileErrorText(reply))
    }
  }

  /** The confirmed overwrite: a plan pinning BOTH identities (source and the
   *  collision), committed immediately by this explicit second click. */
  async function commitOverwriteRename(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const from = renaming()
    const to = overwriteTarget()
    if (!context || !activeScope || !from || !to) return
    try {
      const liveFrom = await exec<{ identity: FileEntry['identity'] }>(
        context,
        activeScope,
        'dev.files.stat',
        {
          worktreeId: context.worktreeId,
          path: pathIn(context, from),
        }
      )
      const liveTo = await exec<{ identity: FileEntry['identity'] }>(
        context,
        activeScope,
        'dev.files.stat',
        {
          worktreeId: context.worktreeId,
          path: pathIn(context, to),
        }
      )
      const plan = await exec<MutationPlanSummary>(
        context,
        activeScope,
        'dev.files.renameOverwritePlan',
        {
          worktreeId: context.worktreeId,
          from: pathIn(context, from),
          to: pathIn(context, to),
          expectedFromIdentity: liveFrom.identity,
          expectedToIdentity: liveTo.identity,
        }
      )
      await exec(context, activeScope, 'dev.files.renameOverwriteCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
      props.onRenamed?.({ worktreeId: context.worktreeId, from, to })
      await relistFolderOf(to)
      returnToRow(to)
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  // ── Recursive delete/copy (#399 residue) ─────────────────────────────────

  /** Dry run: the plan enumerates every item (bounded, a link as itself);
   *  the pane shows the item count and arms the confirmed commit. */
  async function planTreeDelete(node: FileTreeNode): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope || !node.identity) return
    // Compare on `summary` — the path this plan was armed for — NOT on
    // `planId`. The provider mints `plan.id` as a UUID, so `planId` can never
    // equal a relative path, the guard was never satisfied on the second click,
    // and `commitPendingTree()` was unreachable: every Delete re-planned and no
    // directory was ever removed, while the button still relabelled to
    // "Confirm". The copy arm below already compared `summary` correctly.
    if (pendingTree()?.summary !== node.relativePath) {
      try {
        const plan = await exec<MutationPlanSummary>(
          context,
          activeScope,
          'dev.files.deleteTreePlan',
          {
            worktreeId: context.worktreeId,
            path: pathIn(context, node.relativePath),
            expectedIdentity: node.identity,
            confirmationId: `files-delete-tree-${node.relativePath}`,
          }
        )
        setPendingTree({
          planId: plan.id,
          digest: plan.digest,
          commitOperation: 'dev.files.deleteTreeCommit',
          summary: node.relativePath,
        })
        focusConfirm()
        ask(`Delete ${node.relativePath}: ${plan.steps.length} items. Confirm to delete.`)
      } catch (reply) {
        setNotice(fileErrorText(reply))
      }
      return
    }
    await commitPendingTree()
  }

  /** Copy arm: the first click plans the copy to `<path>-copy` and shows the
   *  dry-run summary; the second click commits it. */
  async function planTreeCopy(node: FileTreeNode): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope || !node.identity) return
    const destination = `${node.relativePath}-copy`
    if (pendingTree()?.summary !== `${node.relativePath} → ${destination}`) {
      try {
        const plan = await exec<MutationPlanSummary>(
          context,
          activeScope,
          'dev.files.copyTreePlan',
          {
            worktreeId: context.worktreeId,
            from: pathIn(context, node.relativePath),
            to: pathIn(context, destination),
            expectedIdentity: node.identity,
            failIfExists: true,
          }
        )
        setPendingTree({
          planId: plan.id,
          digest: plan.digest,
          commitOperation: 'dev.files.copyTreeCommit',
          summary: `${node.relativePath} → ${destination}`,
        })
        focusConfirm()
        ask(
          `Copy ${node.relativePath} to ${destination}: ${plan.steps.length} items. Confirm to copy.`
        )
      } catch (reply) {
        setNotice(fileErrorText(reply))
      }
      return
    }
    await commitPendingTree()
  }

  async function commitPendingTree(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const pending = pendingTree()
    if (!context || !activeScope || !pending) return
    setPendingTree(undefined)
    // The summary is the deleted folder, or "from → to" for a copy beside it.
    const folder = pending.summary.split(' → ')[0] ?? pending.summary
    focusRow(folder)
    const deleted = pending.commitOperation === 'dev.files.deleteTreeCommit'
    const beside = deleted ? rowBeside(folder) : undefined
    try {
      await executeOperation(
        props.runtime,
        activeScope,
        pending.commitOperation,
        { planId: pending.planId, planDigest: pending.digest },
        rootTarget(context)
      )
      setNotice(undefined)
      await relistFolderOf(folder)
      if (beside !== undefined) returnToRow(beside)
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  /** The git state a row's name colour shows, in words. */
  const gitState = (node: FileTreeNode): string | undefined => {
    const tint = tints().get(node.relativePath)
    return tint && (node.kind === 'directory' ? 'contains changes' : tint)
  }
  const rowTitle = (node: FileTreeNode): string =>
    [node.name, gitState(node)].filter(Boolean).join(', ')

  // ── Row menu: the row's More button and the tree's right-click menu ─────────

  // The row whose More menu is open keeps its actions shown; the row right-clicked names the
  // context menu's target (null: empty space under the rows, which offers root actions).
  const [menuOpenFor, setMenuOpenFor] = createSignal<string | undefined>()
  const [contextNode, setContextNode] = createSignal<FileTreeNode | null>(null)

  /** What a row waits on before its confirming second press, if anything. */
  function armedAction(node: FileTreeNode): 'delete' | 'copy' | undefined {
    const pending = pendingTree()?.summary
    if (confirmDelete() === node.relativePath || pending === node.relativePath) return 'delete'
    if (pending === `${node.relativePath} → ${node.relativePath}-copy`) return 'copy'
    return undefined
  }

  function disarm(node: FileTreeNode): void {
    setConfirmDelete(undefined)
    setPendingTree(undefined)
    setNotice(undefined)
    focusRow(node.relativePath)
  }

  function addToAgent(node: FileTreeNode): void {
    if (props.onAddToAgent?.(node.relativePath) === false)
      setNotice('Open a chat or terminal to add files to')
  }

  async function copyRelativePath(node: FileTreeNode): Promise<void> {
    try {
      await navigator.clipboard.writeText(node.relativePath)
    } catch {
      setNotice('Clipboard unavailable')
    }
  }

  /** One list of row actions for both menus, so right-click is never the only way to an action. */
  function rowMenuItems(node: FileTreeNode, parts: RowMenuParts): JSX.Element {
    const { Item, Separator } = parts
    const folder = node.kind === 'directory'
    const opener = () => props.externalOpen?.openerFor(node.relativePath)
    return (
      <>
        <Show when={props.onAddToAgent}>
          <Item onSelect={() => addToAgent(node)}>
            <AtSign aria-hidden="true" />
            Add to agent
          </Item>
        </Show>
        <Show when={props.onOpenFile && props.splitEditor !== false && !folder}>
          <Item onSelect={() => openFile(node, { side: true })}>
            <Columns2 aria-hidden="true" />
            Open to the side
          </Item>
        </Show>
        <Show when={props.externalOpen && !folder}>
          <Item onSelect={() => void openExternally(node)}>
            <ExternalLink aria-hidden="true" />
            {opener() ? `Open in ${opener()!.label}` : 'Open with default app'}
          </Item>
        </Show>
        <Item onSelect={() => void copyRelativePath(node)}>
          <Copy aria-hidden="true" />
          Copy path
        </Item>
        <Show when={props.manageEntries !== false}>
          <Separator />
          <Item onSelect={() => void beginCreate('file', node)}>
            <FilePlus aria-hidden="true" />
            New file
          </Item>
          <Item onSelect={() => void beginCreate('directory', node)}>
            <FolderPlus aria-hidden="true" />
            New folder
          </Item>
          <Separator />
          <Item
            shortcut={shortcutTooltip('focus.files-rename')?.join(isMacPlatform() ? '' : '+')}
            keyshortcuts={shortcutAria('focus.files-rename')}
            onSelect={() => beginRename(node)}
          >
            <Pencil aria-hidden="true" />
            Rename
          </Item>
          <Show when={folder}>
            <Item onSelect={() => void planTreeCopy(node)}>
              <CopyPlus aria-hidden="true" />
              Duplicate
            </Item>
          </Show>
          <Item variant="destructive" onSelect={() => void deleteFile(node)}>
            <Trash2 aria-hidden="true" />
            Delete
          </Item>
        </Show>
      </>
    )
  }

  // Quick-open (#399 residue): a keyboard-first file picker (Ctrl/Cmd+P) over
  // the currently loaded paths, ranked fuzzily, opening through the same
  // onOpenFile path as tree selection. Bounded to 20 results.
  const [quickOpenOpen, setQuickOpenOpen] = createSignal(false)
  const [quickOpenQuery, setQuickOpenQuery] = createSignal('')
  // Only walked while a picker is showing; the tree changes on every expand.
  const loadedPaths = createMemo((): readonly string[] =>
    quickOpenOpen() || filter().length > 0 ? flattenPaths(nodes()) : []
  )
  // One index per loaded path set: lowercased once, and narrowed key by key.
  const quickOpenIndex = createMemo(() => createQuickOpenIndex(loadedPaths()))
  const quickOpenParsed = createMemo(() => parseQuickOpenQuery(quickOpenQuery()))
  // Quick open and the filter search the whole worktree through the host (`dev.files.find`, the
  // same file set ripgrep walks); a host without it falls back to the folders already loaded here.
  const [found, setFound] = createSignal<
    Readonly<{ text: string; paths: readonly string[] }> | undefined
  >()
  const findText = () => (quickOpenOpen() ? quickOpenParsed().text : filter().trim())
  const [findUnavailable, setFindUnavailable] = createSignal(false)
  createEffect(
    // The worktree is part of the question: the filter's text stays when it changes.
    () => [findText(), worktree()] as const,
    ([text, context]) => {
      if (text.length === 0 || !context || untrack(findUnavailable)) return
      const timer = setTimeout(() => void findPaths(text), FIND_DEBOUNCE_MS)
      return () => clearTimeout(timer)
    }
  )
  async function findPaths(text: string): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      const page = await exec<{ items: readonly { relativePath: string }[] }>(
        context,
        activeScope,
        'dev.files.find',
        { worktreeId: context.worktreeId, query: text, limit: FIND_LIMIT }
      )
      if (findText() !== text || worktree() !== context) return
      setFound({ text, paths: page.items.map((item) => item.relativePath) })
    } catch (reply) {
      const code = (reply as { error?: { code?: string } })?.error?.code
      // An older host has no `dev.files.find` (or no ripgrep): keep to the loaded folders for
      // this pane's life. A search that failed otherwise tries again on the next keystroke.
      if (code !== undefined && FIND_UNSUPPORTED.has(code)) setFindUnavailable(true)
    }
  }
  const pathsMatching = (text: string): readonly string[] => {
    const server = found()
    return !findUnavailable() && server?.text === text
      ? server.paths
      : quickOpenIndex().search(text)
  }
  const quickOpenResults = createMemo((): readonly string[] => {
    const text = quickOpenParsed().text
    return withRecentFirst(pathsMatching(text), props.recentPaths ?? [], text)
  })
  const filterResults = createMemo((): readonly string[] => pathsMatching(filter().trim()))
  const noMatch = () => (findUnavailable() ? 'No match in loaded files' : 'No match')
  // An empty box asked for nothing: it lists recent files, and says nothing when there are none.
  const quickOpenMissed = () => quickOpenParsed().text !== '' && quickOpenResults().length === 0

  // A plain search box over a list of buttons: cmdk and the Kobalte dialog it
  // sits in cost more bytes than the whole picker, for a non-modal list under
  // the toolbar. Enter opens the top match; arrows move focus through results.
  let filterField: HTMLInputElement | undefined
  let quickOpenOpener: HTMLElement | null = null
  const [quickOpenResultsElement, setQuickOpenResultsElement] = createSignal<HTMLUListElement>()

  const [quickOpenPanel, setQuickOpenPanel] = createSignal<HTMLElement>()

  onCleanup(props.registerQuickOpen?.(() => openQuickOpen()) ?? (() => undefined))

  function openQuickOpen(): void {
    // Already open: the opener (or Ctrl+P) just brings the search box back.
    const panel = quickOpenPanel()
    if (quickOpenOpen() && panel) {
      panel.querySelector('input')?.focus()
      return
    }
    setNotice(undefined)
    setQuickOpenQuery('')
    quickOpenOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuickOpenOpen(true)
  }

  /** Closing from outside the panel must leave focus where the user put it. */
  function closeQuickOpen(restoreFocus = true): void {
    setQuickOpenOpen(false)
    setQuickOpenQuery('')
    if (restoreFocus) quickOpenOpener?.focus()
    quickOpenOpener = null
  }

  // Like a popover: a pointer press, focus move or Escape anywhere else
  // dismisses it. The opener counts as inside so pressing it again refocuses
  // the search box instead of closing and reopening.
  const insideQuickOpen = (target: EventTarget | null): boolean =>
    target instanceof Element &&
    (quickOpenPanel()?.contains(target) === true ||
      target.closest('[data-quick-open-opener]') !== null)
  const dismissQuickOpenOutside = (event: Event): void => {
    if (!insideQuickOpen(event.target)) closeQuickOpen(false)
  }
  const dismissQuickOpenOnEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
    const active = document.activeElement
    // Escape from inside the panel (or with nothing focused) returns focus to
    // the opener; from anywhere else it only dismisses.
    closeQuickOpen(
      active === null || active === document.body || quickOpenPanel()?.contains(active) === true
    )
  }
  createEffect(quickOpenOpen, (open) => {
    if (!open) return
    document.addEventListener('pointerdown', dismissQuickOpenOutside, true)
    document.addEventListener('focusin', dismissQuickOpenOutside)
    document.addEventListener('keydown', dismissQuickOpenOnEscape)
    return () => {
      document.removeEventListener('pointerdown', dismissQuickOpenOutside, true)
      document.removeEventListener('focusin', dismissQuickOpenOutside)
      document.removeEventListener('keydown', dismissQuickOpenOnEscape)
    }
  })

  /** Move focus through the result buttons; `from` is -1 for the search box. */
  function moveQuickOpenFocus(from: number, step: 1 | -1): void {
    const buttons = [...(quickOpenResultsElement()?.querySelectorAll('button') ?? [])]
    if (buttons.length === 0) return
    const next = from + step
    // Wrap between the search box (index -1) and the first/last result.
    if (next < 0) buttons[buttons.length - 1]?.focus()
    else if (next >= buttons.length) buttons[0]?.focus()
    else buttons[next]?.focus()
  }

  /** Quick open keeps the file open (Zed opens finder picks outside the preview slot), at the
   *  `:line` the query named. */
  function openQuickOpenResult(relativePath: string): Promise<void> {
    const { line, column } = quickOpenParsed()
    const at = {
      pin: true,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    }
    closeQuickOpen()
    return openFoundPath(relativePath, at)
  }

  /** Opens a found file; one in a folder not loaded here is looked up first. */
  async function openFoundPath(
    relativePath: string,
    at: Readonly<{ pin?: boolean; line?: number; column?: number }> = {}
  ): Promise<void> {
    const node = nodeIndex().get(relativePath)
    if (node) {
      openFile(node, at)
      return
    }
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope || !props.onOpenFile) return
    try {
      const entry = await exec<FileEntry>(context, activeScope, 'dev.files.stat', {
        worktreeId: context.worktreeId,
        path: pathIn(context, relativePath),
      })
      props.onOpenFile({
        worktreeId: context.worktreeId,
        generation: context.generation,
        relativePath,
        identity: entry.identity,
        rootIdentity: context.rootIdentity,
        ...at,
      })
      void revealPath(relativePath)
    } catch (reply) {
      setNotice(fileErrorText(reply))
    }
  }

  // The filter is a QUICK-OPEN jump, not a tree filter: the `<Show>` below
  // renders the quick-open ranking of `filter()` whenever a query is typed,
  // so the tree rows are not on screen at all in that state. This used to also
  // build a filtered tree and a Set of every path in it on each keystroke —
  // an O(n) clone plus an O(n) set over the whole workspace, for a result that
  // was never rendered. With a query active the row list is only read for
  // `rowSlice().total`, which nothing displays while the list is hidden, so it
  // is measured from the unfiltered tree.
  const rows = createMemo((): readonly VisibleRow[] => {
    const shown = visibleRows(nodes(), expanded())
    const pending = creating()
    if (!pending) return shown
    // The inline name row goes first inside its folder, where the new entry will appear.
    const at =
      pending.folder === ''
        ? -1
        : shown.findIndex((row) => row.node.relativePath === pending.folder)
    const depth = at === -1 ? 0 : (shown[at]?.depth ?? 0) + 1
    const row: VisibleRow = {
      node: { name: '', relativePath: PENDING_ROW_ID, kind: pending.kind, children: [] },
      depth,
      hasChildren: false,
    }
    return [...shown.slice(0, at + 1), row, ...shown.slice(at + 1)]
  })
  const rowGeometryModel = new RowGeometry()
  const [geometryRevision, setGeometryRevision] = createSignal(0)
  const rowGeometry = createMemo(() => {
    rowGeometryModel.replaceItems(rows().map((row) => row.node.relativePath))
    return rowGeometryModel
  })
  const treeItems = createMemo(() =>
    rows()
      .filter((row) => row.node.relativePath !== PENDING_ROW_ID)
      .map((row): TreeItemDescriptor => {
        const id = row.node.relativePath
        const parentEnd = id.lastIndexOf('/')
        return {
          id,
          parentId: parentEnd === -1 ? null : id.slice(0, parentEnd),
          level: row.depth + 1,
          expandable: row.hasChildren,
          expanded: row.hasChildren && expanded().has(id),
        }
      })
  )
  const treeItemById = createMemo(() => new Map(treeItems().map((item) => [item.id, item])))
  // The active row, or once something outside the pane removed it, the row that took its place. The
  // tree would fall back to its first row, and scroll there.
  let listedBefore: readonly TreeItemDescriptor[] = []
  const activeRowId = createMemo((previous: string | null | undefined): string | null => {
    const wanted = wantedRowId()
    const items = treeItems()
    const present = treeItemById()
    const before = listedBefore
    listedBefore = items
    if (wanted === null || present.has(wanted)) return wanted
    if (previous != null && previous !== wanted && present.has(previous)) return previous
    const at = before.findIndex((item) => item.id === (previous ?? wanted))
    if (at === -1) return wanted
    const near =
      before.slice(at + 1).find((item) => present.has(item.id)) ??
      before.slice(0, at).findLast((item) => present.has(item.id))
    return near?.id ?? wanted
  })
  // The composite syncs the host's active row to its effective default (the
  // first row) on mount, so "active" alone must not pin the window — that
  // would stick the pane at the top forever. Only a row the USER focused pins
  // the window (unbounded, so a focused row stays mounted through scrolls and
  // keyboard moves past the edge keep it reachable).
  const [userFocusedRow, setUserFocusedRow] = createSignal(false)
  const rowSlice = createMemo(() => {
    // Read rows directly because the geometry memo mutates its stable Fenwick
    // tree in place as the visible projection changes.
    rows()
    geometryRevision()
    const geometry = rowGeometry()
    const pin =
      userFocusedRow() && activeRowId() !== null ? geometry.indexOf(activeRowId()!) : undefined
    const slice = rowWindow({
      geometry,
      pinIndex: pin === -1 ? undefined : pin,
      scrollTop: scrollTop(),
      viewportHeight: viewportHeight(),
    })
    return slice
  })
  const windowedRows = createMemo(() => rows().slice(rowSlice().start, rowSlice().end))
  const pendingMeasurements = new Map<string, number>()
  let measurementFrame: number | undefined
  let measurementScheduled = false
  let measurementsDisposed = false
  let viewportObserver: ResizeObserver | undefined
  let viewportFrame: number | undefined

  /** Measures the scroll container; a pane that has never been measured still
   *  renders its first window, and this corrects it on the first frame. */
  function measureTree(): void {
    if (!treeElement) return
    setViewportHeight(treeElement.clientHeight)
    setScrollTop(treeElement.scrollTop)
  }

  function attachTree(element: HTMLDivElement): void {
    treeElement = element
    setTreeScroller(element)
    measureTree()
    if (typeof ResizeObserver !== 'undefined') {
      viewportObserver?.disconnect()
      viewportObserver = new ResizeObserver(measureTree)
      viewportObserver.observe(element)
    }
    if (typeof requestAnimationFrame === 'function') {
      if (viewportFrame !== undefined) cancelAnimationFrame(viewportFrame)
      viewportFrame = requestAnimationFrame(() => {
        viewportFrame = undefined
        measureTree()
      })
    }
  }

  function flushRowMeasurements(): void {
    measurementScheduled = false
    measurementFrame = undefined
    if (measurementsDisposed || pendingMeasurements.size === 0) return

    const geometry = rowGeometry()
    const element = treeElement
    const oldScrollTop = element?.scrollTop ?? scrollTop()
    const oldViewportHeight = element?.clientHeight ?? viewportHeight()
    const oldTotalSize = geometry.totalSize
    // The bootstrap render has no extent yet (totalSize 0 until the first
    // measurement lands): that state is not "at the bottom", and treating it
    // so slammed the first measured layout to the end of the list.
    const hadExtent = oldTotalSize > 0
    const atBottom = hadExtent && oldScrollTop + oldViewportHeight >= oldTotalSize - 2
    const distanceFromBottom = Math.max(0, oldTotalSize - oldScrollTop - oldViewportHeight)
    const anchorIndex = geometry.indexAtOffset(oldScrollTop)
    const anchorId = geometry.idAt(anchorIndex)
    const anchorOffset = oldScrollTop - geometry.offsetAt(anchorIndex)
    // The row the user focused, when it was in view before these measurements landed. Keeping the
    // top row still (below) can push it past the bottom edge when rows between them grow: after a
    // keyboard reveal at 200% root text, the rows mounted around the revealed row measure taller
    // than the shared estimate in a later frame, and the revealed row ended 8px below the edge.
    const focusedId = userFocusedRow() ? activeRowId() : null
    const focusedIndex = focusedId === null ? -1 : geometry.indexOf(focusedId)
    const focusedTop = focusedIndex < 0 ? 0 : geometry.offsetAt(focusedIndex)
    const focusedInView =
      hadExtent &&
      focusedIndex >= 0 &&
      focusedTop + geometry.blockSizeAt(focusedIndex) > oldScrollTop &&
      focusedTop < oldScrollTop + oldViewportHeight
    const changed = geometry.applyMeasurements(
      [...pendingMeasurements].map(([id, blockSize]) => ({ id, blockSize }))
    )
    pendingMeasurements.clear()
    if (!changed) return

    // Resizing rows above the viewport must not move the user's current item;
    // when already at the end, preserve the same distance from the end instead.
    setGeometryRevision((revision) => revision + 1)
    if (element) {
      const nextIndex = anchorId === undefined ? -1 : geometry.indexOf(anchorId)
      const desiredTop = !hadExtent
        ? oldScrollTop
        : atBottom
          ? geometry.totalSize - oldViewportHeight - distanceFromBottom
          : nextIndex >= 0
            ? geometry.offsetAt(nextIndex) + anchorOffset
            : oldScrollTop
      const maxScrollTop = Math.max(0, geometry.totalSize - oldViewportHeight)
      element.scrollTop = Math.max(0, Math.min(maxScrollTop, desiredTop))
      setViewportHeight(element.clientHeight)
      setScrollTop(element.scrollTop)
      if (focusedInView && focusedId !== null) keepRowInScrollport(focusedId)
    }
  }

  /** Scrolls the least distance that puts row `id` fully inside the scrollport. Geometry offsets
   *  are measured from the scroll content's start, but the tree's block padding sits above row 0,
   *  so it is added or the row lands padding-height past the edge. Returns whether it scrolled. */
  function keepRowInScrollport(id: string): boolean {
    // A point-in-time measurement: the tree view calls this from its own effects.
    const geometry = untrack(rowGeometry)
    const index = geometry.indexOf(id)
    if (index < 0 || !treeElement || !geometry.isMeasured) return false
    const paddingTop = Number.parseFloat(getComputedStyle(treeElement).paddingTop) || 0
    const top = paddingTop + geometry.offsetAt(index)
    const bottom = top + geometry.blockSizeAt(index)
    const current = treeElement.scrollTop
    const viewportBottom = current + treeElement.clientHeight
    const next =
      top < current ? top : bottom > viewportBottom ? bottom - treeElement.clientHeight : current
    if (next === current) return false
    treeElement.scrollTop = Math.max(0, next)
    setScrollTop(treeElement.scrollTop)
    return true
  }

  function queueRowMeasurement(id: string, rawBlockSize: number): void {
    // Pixel-snap reported border boxes: sub-pixel wobble between rows would
    // keep refining the shared estimate and drift the total scroll extent.
    const blockSize = Math.round(rawBlockSize)
    if (measurementsDisposed || !Number.isFinite(blockSize) || blockSize <= 0) return
    pendingMeasurements.set(id, blockSize)
    if (measurementScheduled) return
    measurementScheduled = true
    if (typeof requestAnimationFrame === 'function') {
      measurementFrame = requestAnimationFrame(flushRowMeasurements)
    } else {
      queueMicrotask(flushRowMeasurements)
    }
  }

  /** The composite asks the host to mount + reveal a row before focus moves to
   *  it. Geometry offsets are exact, and unlike the browser's focus
   *  scroll-into-view this respects the tree's padding, so the revealed row
   *  lands fully inside the scrollport. */
  function revealTreeItem(id: string): void {
    if (!keepRowInScrollport(id)) return
    // The geometry's estimate can lag a root-text resize (unseen rows use the
    // last shared mean), so verify against the laid-out row and correct once
    // the frame settles.
    // Runs as a macrotask: the composite's focus-scroll is queued as a
    // microtask right after this reveal, and correcting before it would just
    // be undone.
    if (typeof setTimeout !== 'function') return
    const correct = () => {
      const scroller = treeElement
      if (!scroller) return
      const el = scroller.querySelector<HTMLElement>(`[data-tree-id="${CSS.escape(id)}"]`)
      if (!el) return
      const box = scroller.getBoundingClientRect()
      const rect = el.getBoundingClientRect()
      if (rect.bottom - box.bottom > 0.5) {
        scroller.scrollTop += rect.bottom - box.bottom
        setScrollTop(scroller.scrollTop)
      } else if (box.top - rect.top > 0.5) {
        scroller.scrollTop += rect.top - box.top
        setScrollTop(scroller.scrollTop)
      }
    }
    setTimeout(correct, 0)
  }

  createEffect(activeRowId, (id) => {
    if (id !== null && untrack(userFocusedRow)) untrack(() => revealTreeItem(id))
  })

  function activateTreeItem(id: string): void {
    const node = nodeIndex().get(id)
    if (!node) return
    if (node.kind === 'directory') void toggleDirectory(node)
    else openFile(node)
  }

  /** A double click keeps the file's tab (it leaves the preview slot). */
  function pinTreeItem(id: string): void {
    const node = nodeIndex().get(id)
    if (node && node.kind !== 'directory') openFile(node, { pin: true })
  }

  /** Expands the folders above a file and scrolls it into view, without moving focus. */
  async function revealPath(relativePath: string): Promise<void> {
    const context = worktree()
    if (!context) return
    for (const folder of ancestorsOf(relativePath)) {
      if (!listed.has(folder)) {
        try {
          await loadDirectory(context, folder)
        } catch {
          return
        }
      }
      if (!expanded().has(folder)) setExpanded((current) => new Set(current).add(folder))
    }
    if (!userFocusedRow()) pickRow(relativePath)
    queueMicrotask(() => keepRowInScrollport(relativePath))
  }

  // Follow the open file (Zed's auto_reveal_entries): switching editor tabs reveals the file here.
  createEffect(
    () => [props.openPath, shownContext()] as const,
    ([openPath, context]) => {
      if (openPath !== undefined && context !== undefined) void untrack(() => revealPath(openPath))
    }
  )

  // Follow the focused terminal's `cd`: its folder opens and scrolls into view.
  createEffect(
    () => [props.followFolder, shownContext()] as const,
    ([folder, context]) => {
      if (folder === undefined || context === undefined) return
      if (folder === '') return
      void untrack(() => revealPath(folder)).then(async () => {
        if (!listed.has(folder)) {
          try {
            await loadDirectory(context, folder)
          } catch {
            return
          }
        }
        if (!expanded().has(folder)) setExpanded((current) => new Set(current).add(folder))
      })
    }
  )

  /** F2 renames; Delete (Cmd+Backspace on a Mac) deletes the focused row: the first press arms
   *  it, the second confirms, as the row's own Delete button does. Both follow the person's keys.
   *  Escape takes an armed press back. */
  function treeKeyDown(event: KeyboardEvent): void {
    if (props.manageEntries === false) return
    const deleteChord = matchShortcut(event, 'focus.files-delete')
    const renameChord = matchShortcut(event, 'focus.files-rename')
    const cancel = event.key === 'Escape'
    // Holding the key down repeats it, which must not answer the question it just asked.
    if (event.defaultPrevented || event.repeat || (!deleteChord && !renameChord && !cancel)) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, [contenteditable="true"]')) return
    const id = activeRowId()
    const node = id === null ? undefined : nodeIndex().get(id)
    if (!node) return
    if (cancel) {
      if (armedAction(node) === undefined) return
      event.preventDefault()
      disarm(node)
    } else if (renameChord) {
      event.preventDefault()
      beginRename(node)
    } else if (deleteChord) {
      event.preventDefault()
      void deleteFile(node)
    }
  }

  function setTreeItemExpanded(id: string, shouldExpand: boolean): void {
    const node = nodeIndex().get(id)
    if (!node || node.kind !== 'directory') return
    if (!shouldExpand) {
      const next = new Set(expanded())
      next.delete(id)
      setExpanded(next)
    } else if (!expanded().has(id)) {
      void toggleDirectory(node)
    }
  }

  onCleanup(() => {
    measurementsDisposed = true
    pendingMeasurements.clear()
    viewportObserver?.disconnect()
    if (measurementFrame !== undefined && typeof cancelAnimationFrame === 'function')
      cancelAnimationFrame(measurementFrame)
    if (viewportFrame !== undefined && typeof cancelAnimationFrame === 'function')
      cancelAnimationFrame(viewportFrame)
  })

  const runtimeReady = () => props.runtime.state().status === 'ready'

  // Over a tree the reason is a toast; with no tree it takes the pane's room instead.
  createNoticeToast(
    () =>
      runtimeReady() && (worktree() || (switching() && nodes().length > 0)) ? notice() : undefined,
    { key: 'files-pane-notice', tone: () => noticeTone() }
  )
  createNoticeToast(
    () =>
      runtimeReady() &&
      statusTruncated() &&
      `Showing the first ${GIT_STATUS_LIMIT} changed paths. This worktree has more, and modification markers past that are not shown.`,
    { key: 'files-status-limit', tone: 'info' }
  )

  return (
    <section
      class="dev-files"
      aria-label="Files"
      onFocusIn={(event) => {
        setUserFocusedRow(true)
        const row = event.target instanceof Element && event.target.closest('[data-tree-id]')
        if (row) pickedRowId = row.getAttribute('data-tree-id')
      }}
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest('[data-files-tree]'))
          treeKeyDown(event)
        // With a host, Open a file is the Dev view's own shortcut, which skips text fields; here
        // it only closes the box from its own input.
        if (matchShortcut(event, 'dev.quick-open')) {
          const inField = event.target instanceof HTMLInputElement
          if (!props.registerQuickOpen || inField) {
            event.preventDefault()
            if (quickOpenOpen()) closeQuickOpen()
            else openQuickOpen()
          }
        }
      }}
    >
      <Show when={contentQuery().length > 0}>
        <section class="dev-files__search" aria-label="Content search results">
          <div class="dev-files__search-head">
            <span role="status">
              {contentSearching()
                ? 'Searching…'
                : (contentFailed() ?? matchSummary(contentRows(), contentTruncated()))}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setFilter('')
                void searchContents('')
                // This button leaves with the results.
                filterField?.focus()
              }}
            >
              Clear search
            </Button>
          </div>
          <For each={contentRows()}>
            {(row) => (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                class="h-auto w-full justify-start"
                title={matchLabel(row)}
                onClick={() =>
                  props.onOpenFile?.({
                    generation: worktree()?.generation ?? 0,
                    identity: row.identity,
                    relativePath: row.path.relativePath,
                    rootIdentity: row.path.rootIdentity,
                    worktreeId: row.path.worktreeId,
                    // The hit's own line, centred, rather than the top of the file.
                    line: row.line,
                    column: row.column,
                  })
                }
              >
                <span class="dev-files__search-row">
                  <span class="dev-files__search-path">
                    <PathLabel path={matchLabel(row)} />
                  </span>
                  <span class="dev-files__search-preview">
                    <For each={previewSegments(row)}>
                      {(segment) => (
                        <span class={cn({ 'dev-files__search-hit': segment.match })}>
                          {segment.text}
                        </span>
                      )}
                    </For>
                  </span>
                </span>
              </Button>
            )}
          </For>
          <Show
            when={contentFailed() === undefined && contentRows().length === CONTENT_SEARCH_LIMIT}
          >
            <p class="dev-files__search-more">
              Only the first {CONTENT_SEARCH_LIMIT} matches are shown; narrow the query to see more.
            </p>
          </Show>
        </section>
      </Show>

      <div class="dev-files__toolbar">
        <Input
          type="search"
          size="sm"
          class="min-w-0 flex-1"
          placeholder="Filter files"
          aria-label="Filter files"
          ref={(element) => (filterField = element)}
          value={filter()}
          onInput={(event) => {
            const text = event.currentTarget.value
            setFilter(text)
            // An emptied box also ends the search inside files that Enter started from it.
            if (text === '' && contentQuery() !== '') void searchContents('')
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || isImeComposing(event)) return
            event.preventDefault()
            void searchContents(event.currentTarget.value)
          }}
        />
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Quick open"
          tooltipShortcut={shortcutTooltip('dev.quick-open')}
          aria-keyshortcuts={shortcutAria('dev.quick-open')}
          data-quick-open-opener=""
          aria-label="Quick open files"
          onClick={() => openQuickOpen()}
        >
          <Search aria-hidden="true" />
        </ActionButton>
        <Show when={props.manageEntries !== false}>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="New file"
            aria-label="New file"
            disabled={!worktree()}
            onClick={() => void beginCreate('file')}
          >
            <FilePlus aria-hidden="true" />
          </ActionButton>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="New folder"
            aria-label="New folder"
            disabled={!worktree()}
            onClick={() => void beginCreate('directory')}
          >
            <FolderPlus aria-hidden="true" />
          </ActionButton>
        </Show>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Refresh files"
          aria-label="Refresh files"
          onClick={() => void refreshInPlace()}
        >
          <RefreshCw aria-hidden="true" />
        </ActionButton>
      </div>
      <Show when={quickOpenOpen()}>
        <section
          ref={setQuickOpenPanel}
          aria-label="Quick open"
          class="absolute inset-x-2 top-10 z-(--z-menu) flex max-h-3/5 flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-xl"
        >
          <Input
            aria-label="Quick open"
            placeholder="Jump to a file…"
            value={quickOpenQuery()}
            ref={(element) => queueMicrotask(() => element.focus())}
            onInput={(event) => setQuickOpenQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                moveQuickOpenFocus(-1, 1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                moveQuickOpenFocus(0, -1)
              } else if (event.key === 'Enter') {
                event.preventDefault()
                const path = quickOpenResults()[0]
                if (path !== undefined) openQuickOpenResult(path)
              } else if (event.key === 'Escape') {
                // Handled here, before a document-level Escape (an open tooltip's) can claim it.
                event.preventDefault()
                closeQuickOpen()
              }
            }}
          />
          <ul
            ref={setQuickOpenResultsElement}
            aria-label="Matching files"
            class="m-0 min-h-0 list-none overflow-y-auto p-0"
            onKeyDown={(event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              event.preventDefault()
              const buttons = [...event.currentTarget.querySelectorAll('button')]
              const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
              moveQuickOpenFocus(at, event.key === 'ArrowDown' ? 1 : -1)
            }}
          >
            <For each={quickOpenResults()}>
              {(path) => (
                <li>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    class="w-full justify-start"
                    onClick={() => openQuickOpenResult(path)}
                  >
                    <FileTypeIcon path={path} class="dev-files__icon" />
                    <PathLabel path={path} />
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <p
            role="status"
            class={quickOpenMissed() ? 'dev-terminal-muted dev-files__quickopen-empty' : 'sr-only'}
          >
            <Show when={quickOpenMissed()}>{noMatch()}</Show>
            <Show when={quickOpenResults().length > 0}>
              {matchCount(quickOpenResults().length)}
            </Show>
          </p>
        </section>
      </Show>
      <Show
        when={runtimeReady()}
        fallback={<p class="dev-empty-state">Waiting for this machine to connect.</p>}
      >
        <Show
          when={worktree() || (switching() && nodes().length > 0)}
          fallback={
            // A worktree that failed to resolve or list says why; with no failure the owner asked
            // for exactly this sentence with no project selected, no hint and no action, at the
            // shared small text size.
            <Show
              when={notice()}
              fallback={
                <p class="dev-empty-state dev-files__empty" role="status">
                  {props.projectWithoutCheckout
                    ? 'This project has no folder open on this computer.'
                    : 'Select a project to browse files.'}
                </p>
              }
            >
              {(shown) => (
                // Nothing else to show: the reason takes the pane's room.
                <p class="dev-empty-state dev-files__empty">{shown()}</p>
              )}
            </Show>
          }
        >
          <Show
            when={filter().length === 0}
            fallback={
              <div class="dev-files__tree">
                <p role="status" class="sr-only">
                  {matchCount(filterResults().length)}
                </p>
                <For each={filterResults()}>
                  {(path) => (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="w-full justify-start"
                      onClick={() => void openFoundPath(path)}
                    >
                      <FileTypeIcon path={path} class="dev-files__icon" />
                      <PathLabel path={path} />
                    </Button>
                  )}
                </For>
                <Show when={filterResults().length === 0 && contentQuery().length === 0}>
                  <p class="dev-terminal-muted dev-files__quickopen-empty">{noMatch()}</p>
                </Show>
              </div>
            }
          >
            <ContextMenu>
              <ContextMenuTrigger
                data-files-tree-menu=""
                data-stale={switching() ? '' : undefined}
                inert={switching()}
                onContextMenu={(event: MouseEvent) => {
                  const id = (event.target as Element | null)
                    ?.closest('[data-tree-id]')
                    ?.getAttribute('data-tree-id')
                  setContextNode((id && nodeIndex().get(id)) || null)
                }}
              >
                <Show when={shownContext() !== undefined && !switching() && rows().length === 0}>
                  <p class="dev-terminal-muted dev-files__quickopen-empty">
                    {filesPreferences().showHidden
                      ? 'This folder is empty.'
                      : 'No files to show. Hidden and ignored files are turned off in Settings.'}
                  </p>
                </Show>
                <Tree
                  ref={attachTree}
                  data-files-tree=""
                  data-overlay-scrollbar-host=""
                  guides
                  aria-label="Worktree files"
                  visibleItems={treeItems()}
                  activeId={activeRowId()}
                  onActiveIdChange={setActiveRowId}
                  onExpand={setTreeItemExpanded}
                  onActivate={activateTreeItem}
                  onRequestReveal={revealTreeItem}
                  onRowSizeChange={queueRowMeasurement}
                  onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
                  typeaheadLabel={(id) => nodeIndex().get(id)?.name ?? ''}
                >
                  <VirtualWindow
                    class="shrink-0"
                    totalSize={rowSlice().totalSize}
                    offset={rowSlice().offset}
                  >
                    <For each={windowedRows()}>
                      {(row) => (
                        <Show
                          when={row.node.relativePath !== PENDING_ROW_ID}
                          fallback={
                            <div
                              class="dev-files__pending"
                              data-tree-id={PENDING_ROW_ID}
                              data-depth={Math.min(row.depth, 15)}
                            >
                              <FileTypeIcon
                                path={
                                  newName() || (row.node.kind === 'directory' ? 'folder' : 'file')
                                }
                                folder={row.node.kind === 'directory'}
                                class="dev-files__icon"
                              />
                              <Input
                                size="sm"
                                class="min-w-0 flex-1"
                                aria-label={
                                  row.node.kind === 'directory'
                                    ? 'New folder name'
                                    : 'New file name'
                                }
                                value={newName()}
                                ref={(element) => queueMicrotask(() => element.focus())}
                                onInput={(event) => setNewName(event.currentTarget.value)}
                                onKeyDown={(event) => {
                                  if (isImeComposing(event)) return
                                  if (event.key === 'Enter') {
                                    event.preventDefault()
                                    void commitCreate()
                                  }
                                  if (event.key === 'Escape') {
                                    event.preventDefault()
                                    cancelCreate()
                                    returnFromCreate()
                                  }
                                }}
                                onBlur={() => {
                                  if (newName().trim().length === 0) cancelCreate()
                                }}
                              />
                            </div>
                          }
                        >
                          <TreeRow
                            class="min-h-6"
                            item={treeItemById().get(row.node.relativePath)!}
                            draggable={renaming() !== row.node.relativePath ? 'true' : 'false'}
                            onDragStart={(event: DragEvent) => dragRow(row.node, event)}
                            data-git-tint={tints().get(row.node.relativePath)}
                            onDoubleClick={pinTreeItem}
                            selected={
                              props.openPath !== undefined &&
                              row.node.relativePath === props.openPath
                            }
                            leading={
                              <FileTypeIcon
                                path={row.node.relativePath}
                                folder={row.hasChildren}
                                open={row.hasChildren && expanded().has(row.node.relativePath)}
                                class="dev-files__icon"
                              />
                            }
                            trailing={
                              <>
                                <TreeRowActions
                                  pinned={
                                    renaming() === row.node.relativePath ||
                                    armedAction(row.node) !== undefined ||
                                    menuOpenFor() === row.node.relativePath
                                  }
                                >
                                  <Show
                                    when={renaming() === row.node.relativePath}
                                    fallback={
                                      <Show
                                        when={armedAction(row.node)}
                                        fallback={
                                          <DropdownMenu
                                            placement="bottom-end"
                                            onOpenChange={(open) =>
                                              setMenuOpenFor(
                                                open ? row.node.relativePath : undefined
                                              )
                                            }
                                          >
                                            <DropdownMenuTrigger
                                              as={ActionButton}
                                              type="button"
                                              variant="ghost"
                                              size="icon-xs"
                                              tooltip="More"
                                              aria-label={`More actions for ${row.node.relativePath}`}
                                            >
                                              <Ellipsis aria-hidden="true" />
                                            </DropdownMenuTrigger>
                                            {/* Solid hands a click in this portalled menu to the row
                                                that hosts it, which would also open the file. */}
                                            <DropdownMenuContent hideArrow onClick={stopRowClick}>
                                              {rowMenuItems(row.node, {
                                                Item: DropdownMenuItem,
                                                Separator: DropdownMenuSeparator,
                                              })}
                                            </DropdownMenuContent>
                                          </DropdownMenu>
                                        }
                                      >
                                        {(armed) => (
                                          <>
                                            <Button
                                              type="button"
                                              variant="destructive"
                                              size="xs"
                                              data-files-confirm=""
                                              aria-label={`Confirm ${armed()} ${row.node.relativePath}`}
                                              onClick={() =>
                                                void (armed() === 'copy'
                                                  ? planTreeCopy(row.node)
                                                  : deleteFile(row.node))
                                              }
                                            >
                                              Confirm
                                            </Button>
                                            <ActionButton
                                              type="button"
                                              variant="ghost"
                                              size="icon-xs"
                                              tooltip="Cancel"
                                              aria-label={`Cancel ${armed()} ${row.node.relativePath}`}
                                              onClick={() => disarm(row.node)}
                                            >
                                              <X aria-hidden="true" />
                                            </ActionButton>
                                          </>
                                        )}
                                      </Show>
                                    }
                                  >
                                    <Input
                                      size="sm"
                                      class="min-w-0 flex-1"
                                      aria-label={`Rename ${row.node.relativePath}`}
                                      value={renameValue()}
                                      ref={(element) =>
                                        queueMicrotask(() => {
                                          element.focus()
                                          if (element.value === row.node.name) element.select()
                                        })
                                      }
                                      onInput={(event) => {
                                        setRenameValue(event.currentTarget.value)
                                        // The question was about the name typed before.
                                        if (overwriteTarget() === undefined) return
                                        setOverwriteTarget(undefined)
                                        setNotice(undefined)
                                      }}
                                      onKeyDown={(event) => {
                                        if (
                                          event.key === 'Enter' &&
                                          !event.repeat &&
                                          !isImeComposing(event)
                                        ) {
                                          if (overwriteTarget()) void commitOverwriteRename()
                                          else void submitRename()
                                        }
                                        if (event.key === 'Escape' && !isImeComposing(event))
                                          cancelRename(row.node.relativePath)
                                      }}
                                    />
                                    <Show when={overwriteTarget() !== undefined}>
                                      <Button
                                        type="button"
                                        variant="destructive"
                                        size="xs"
                                        aria-label={`Confirm overwrite ${overwriteTarget()}`}
                                        onClick={() => void commitOverwriteRename()}
                                      >
                                        Overwrite
                                      </Button>
                                    </Show>
                                  </Show>
                                </TreeRowActions>
                              </>
                            }
                          >
                            <span class="dev-files__name" title={rowTitle(row.node)}>
                              {row.node.name}
                            </span>
                            <Show when={gitState(row.node)}>
                              {(state) => <span class="sr-only">{`, ${state()}`}</span>}
                            </Show>
                          </TreeRow>
                        </Show>
                      )}
                    </For>
                  </VirtualWindow>
                </Tree>
                <OverlayScrollbar
                  scroller={treeScroller()}
                  scrollTop={scrollTop()}
                  viewportHeight={viewportHeight()}
                  contentHeight={rowSlice().totalSize}
                />
              </ContextMenuTrigger>
              <ContextMenuContent>
                <Show
                  when={contextNode()}
                  fallback={
                    <>
                      <ContextMenuItem onSelect={() => void beginCreate('file', 'root')}>
                        <FilePlus aria-hidden="true" />
                        New file
                      </ContextMenuItem>
                      <ContextMenuItem onSelect={() => void beginCreate('directory', 'root')}>
                        <FolderPlus aria-hidden="true" />
                        New folder
                      </ContextMenuItem>
                    </>
                  }
                >
                  {(node) =>
                    rowMenuItems(node(), { Item: ContextMenuItem, Separator: ContextMenuSeparator })
                  }
                </Show>
              </ContextMenuContent>
            </ContextMenu>
          </Show>
        </Show>
      </Show>
    </section>
  )
}

/** A path as its file name, then its folder: a narrow pane cuts the folder and keeps the name. */
function PathLabel(props: { path: string }): JSX.Element {
  const split = () => props.path.lastIndexOf('/')
  return (
    <span class="dev-files__path" title={props.path}>
      <span class="sr-only">{props.path}</span>
      <span aria-hidden="true">{props.path.slice(split() + 1)}</span>
      <Show when={split() > 0}>
        <span class="dev-files__path-folder" aria-hidden="true">
          {props.path.slice(0, split())}
        </span>
      </Show>
    </span>
  )
}

/** A row dragged out of the tree carries its `@path` mention, for the composer or a terminal. */
function dragRow(node: FileTreeNode, event: DragEvent): void {
  if (!event.dataTransfer) return
  const mention = agentPathMention(node.relativePath)
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData('text/plain', mention)
  event.dataTransfer.setData(AGENT_PATH_DRAG_TYPE, mention)
}

const matchCount = (count: number): string =>
  count === 0 ? 'No match' : count === 1 ? '1 file' : `${count} files`

const stopRowClick = (event: MouseEvent) => event.stopPropagation()

/** Matches the provider's page cap for `dev.git.status`. */
export const GIT_STATUS_LIMIT = 500

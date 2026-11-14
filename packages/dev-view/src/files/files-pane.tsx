/*
 * Files pane (#399): virtualization-friendly lazy tree over `dev.files.list`,
 * client-side filter with quick-open ranking, git modified markers from
 * `dev.git.status`, create/delete with explicit confirmation, rename with a
 * plan/commit overwrite path, and recursive delete/copy of directories
 * through their dry-run plan summaries (#399 residue). Selecting a file
 * hands a WorkspacePath + identity to the central editor surface.
 */
import type { FileEntry, Scope } from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import {
  Copy,
  ExternalLink,
  FilePlus,
  Pencil,
  Trash2,
  RefreshCw,
  Search,
} from 'lucide-solid'
import {
  For,
  Show,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  type JSX,
} from 'solid-js'

import type { DevRuntimeService } from '../platform'
import {
  fuzzyQuickOpen,
  markerBadge,
  markerMap,
  mergeListing,
  visibleRows,
  type FileTreeNode,
  type ModificationMarker,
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
  pushInvalidationDecision,
  refenceStatusCache,
  type StatusCacheSnapshot,
} from './status-cache'
import { executeOperation, resolveWorktreeContext, type WorktreeContext } from './worktree-context'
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

/**
 * The host's way to open a file outside the app (desktop only). `openerFor` names the editor to
 * use for a file, or undefined to hand it to the system's default app for that file type.
 */
export type FilesExternalOpen = Readonly<{
  openerFor(relativePath: string): Readonly<{ id: string; label: string }> | undefined
}>

export type FilesPaneProps = Readonly<{
  runtime: DevRuntimeService
  /** Offers "Open externally" on each file row; absent on the web, which cannot open a local file. */
  externalOpen?: FilesExternalOpen
  /**
   * The selected session's worktree. Resolved in preference to "the first
   * ready worktree on the node", which showed and acted on the wrong worktree
   * whenever a node had more than one.
   */
  worktreeId?: string
  /**
   * The open file's worktree-relative path, when it belongs to this pane's
   * worktree. The tree marks that row with the shared selected-row
   * affordance, so the opened file stays identifiable after focus moves to
   * the editor leaf.
   */
  openPath?: string
  /** Raised when the user opens a file; the central editor leaf consumes it. */
  onOpenFile?: (file: {
    worktreeId: string
    generation: number
    relativePath: string
    identity: FileEntry['identity']
    rootIdentity: WorktreeContext['rootIdentity']
  }) => void
}>

const LIST_PAGE = 500
/** First re-check while the selected session's worktree is not ready yet; doubles up to the cap. */
const NOT_READY_RETRY_MS = 1_500
const NOT_READY_RETRY_MAX_MS = 15_000
/** Coalesces a burst of `git.statusInvalidated` pushes into one status read. */
const PUSH_INVALIDATION_DEBOUNCE_MS = 150

const EMPTY_MARKERS: ReadonlyMap<string, ModificationMarker> = new Map()

const depthOf = (relativePath: string): number => relativePath.split('/').length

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
  const [worktree, setWorktree] = createSignal<WorktreeContext | undefined>()
  const [nodes, setNodes] = createSignal<readonly FileTreeNode[]>([])
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = createSignal('')
  // Content search is a separate result set from the listing filter: the
  // filter narrows what is already loaded, this asks the host's ripgrep.
  const [contentRows, setContentRows] = createSignal<readonly ContentSearchRow[]>([])
  const [contentTruncated, setContentTruncated] = createSignal(false)
  const [contentFailed, setContentFailed] = createSignal<string | undefined>(undefined)
  const [contentQuery, setContentQuery] = createSignal('')
  // Windowed rendering (#677): the tree renders a slice of its flattened rows,
  // so what is on screen decides what exists in the DOM.
  const [scrollTop, setScrollTop] = createSignal(0)
  const [viewportHeight, setViewportHeight] = createSignal(0)
  const [activeRowId, setActiveRowId] = createSignal<string | null>(null)
  let treeElement: HTMLDivElement | undefined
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
  const [notice, setNotice] = createSignal<string | undefined>()
  const [statusTruncated, setStatusTruncated] = createSignal(false)
  const [confirmDelete, setConfirmDelete] = createSignal<string | undefined>()
  const [creating, setCreating] = createSignal(false)
  const [newName, setNewName] = createSignal('')
  // Rename flow (#399 residue): plain rename first; a named-collision
  // refusal arms the explicit plan/commit overwrite confirm.
  const [renaming, setRenaming] = createSignal<string | undefined>()
  const [renameValue, setRenameValue] = createSignal('')
  const [overwriteTarget, setOverwriteTarget] = createSignal<string | undefined>()
  // A planned tree mutation awaiting its explicit confirmed commit.
  const [pendingTree, setPendingTree] = createSignal<PendingTreePlan | undefined>()

  const [contextVersion, setContextVersion] = createSignal(0)

  // Latest-wins tokens: a context load or a marker read that a newer one
  // superseded (a session switch, a refresh, a burst of push invalidations)
  // publishes nothing, so an older reply can never overwrite a newer one.
  let loadToken = 0
  let markerToken = 0
  let loadedWorktreeId: string | undefined | null = null
  let currentLoad: Promise<void> = Promise.resolve()
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = NOT_READY_RETRY_MS
  let markerTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    loadToken += 1
    markerToken += 1
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    if (markerTimer !== undefined) clearTimeout(markerTimer)
  })

  // ── Push invalidation (M12) ─────────────────────────────────────────────────
  //
  // The marker cache consumes the shell watcher lane's pushes through the
  // shared decision (status-cache.pushInvalidationDecision): a same-generation
  // tree change kills the markers and repopulates through the
  // capability-checked pull, a moved generation re-resolves the context
  // (re-fence), and the watcher's own refreshed/stopped bookkeeping is
  // ignored. Push never carries marker bytes; with no event surface (web
  // non-desktop runtime) the pane keeps generation-fenced pull. A burst of
  // invalidations (a checkout touches many paths) is coalesced into one read.
  let disposePush: (() => void) | undefined
  let pushWired = false
  function scheduleMarkerRefresh(): void {
    if (markerTimer !== undefined) clearTimeout(markerTimer)
    markerTimer = setTimeout(() => {
      markerTimer = undefined
      void refreshMarkers()
    }, PUSH_INVALIDATION_DEBOUNCE_MS)
  }
  function wirePushInvalidation(activeScope: Scope): void {
    if (pushWired) return
    pushWired = true
    const events = props.runtime.events?.()
    if (!events) return
    disposePush = events.on('git.statusInvalidated', activeScope, (event) => {
      const context = worktree()
      if (!context) return
      const decision = pushInvalidationDecision(context, event)
      if (decision === 'invalidate') scheduleMarkerRefresh()
      else if (decision === 'refence') void refresh()
    })
  }
  onCleanup(() => disposePush?.())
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
    markerToken += 1
    if (markerTimer !== undefined) clearTimeout(markerTimer)
    markerTimer = undefined
    setWorktree(undefined)
    setNodes([])
    setExpanded(new Set<string>())
    setMarkerCache(emptyStatusCache<ReadonlyMap<string, ModificationMarker>>(0))
    setStatusTruncated(false)
    setNotice(undefined)
    setConfirmDelete(undefined)
    setCreating(false)
    setNewName('')
    setRenaming(undefined)
    setOverwriteTarget(undefined)
    setPendingTree(undefined)
    setContentRows([])
    setContentTruncated(false)
    setContentFailed(undefined)
    setContentQuery('')
    setActiveRowId(null)
  }

  // The context follows the selected session's worktree: the pane stays
  // mounted across a session switch, so the id is part of the source and a
  // change re-resolves (and first clears) everything the pane holds.
  createResource(
    () => ({
      worktreeId: props.worktreeId,
      version: contextVersion(),
      ready: props.runtime.state().status === 'ready',
    }),
    ({ worktreeId }) => {
      const token = ++loadToken
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      retryTimer = undefined
      if (worktreeId !== loadedWorktreeId) {
        loadedWorktreeId = worktreeId
        retryDelay = NOT_READY_RETRY_MS
        resetForWorktree()
      }
      currentLoad = loadContext(token, worktreeId)
      return currentLoad
    }
  )

  async function loadContext(token: number, worktreeId: string | undefined): Promise<void> {
    const activeScope = scope()
    if (!activeScope || props.runtime.state().status !== 'ready') return
    wirePushInvalidation(activeScope)
    try {
      const context = await resolveWorktreeContext(props.runtime, activeScope, worktreeId)
      if (token !== loadToken) return
      const previous = worktree()
      setWorktree(context)
      if (!context) {
        setNodes([])
        // The selected session's worktree is still being prepared (or is past
        // what one read covers): check again rather than binding to another.
        if (worktreeId !== undefined) scheduleNotReadyRetry()
        return
      }
      retryDelay = NOT_READY_RETRY_MS
      // A re-resolved context whose generation moved is a re-fence: old
      // markers die with their generation before the refresh re-proves.
      setMarkerCache((current) => refenceStatusCache(current, context.generation))
      // A refresh of the same worktree keeps the folders the person opened.
      const keep: ReadonlySet<string> =
        previous?.worktreeId === context.worktreeId ? expanded() : new Set<string>()
      const [tree] = await Promise.all([listTree(context, keep), refreshMarkers(context)])
      if (token !== loadToken) return
      setNodes(tree.nodes)
      setExpanded(tree.expanded)
    } catch (reply) {
      if (token !== loadToken) return
      setWorktree(undefined)
      setNodes([])
      if (worktreeId !== undefined) setNotice(describeError(reply))
    }
  }

  function scheduleNotReadyRetry(): void {
    const delay = retryDelay
    retryDelay = Math.min(retryDelay * 2, NOT_READY_RETRY_MAX_MS)
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      setContextVersion((version) => version + 1)
    }, delay)
  }

  const exec = <T = unknown,>(
    context: WorktreeContext,
    activeScope: Scope,
    operation: Parameters<typeof executeOperation>[2],
    body: Record<string, unknown>
  ) => executeOperation<T>(props.runtime, activeScope, operation, body, rootTarget(context))

  /** Every browsable entry of one directory, following its cursor. */
  async function listDirectory(
    context: WorktreeContext,
    relativePath: string
  ): Promise<readonly FileEntry[]> {
    const activeScope = scope()
    if (!activeScope) return []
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
      // Git's own bookkeeping folder (or, in a session worktree, its one-line pointer file) is not
      // something to browse or edit from here; it would only invite a stray edit.
      for (const entry of page.items) {
        if (entry.path.relativePath.split('/').at(-1) !== '.git') entries.push(entry)
      }
      cursor = page.nextCursor
    } while (cursor)
    return entries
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
    const [root, ...listed] = await Promise.all([
      listDirectory(context, ''),
      ...reachable.map((path) =>
        listDirectory(context, path).catch((): readonly FileEntry[] | undefined => undefined)
      ),
    ])
    let tree = mergeListing([], root ?? [])
    const open = new Set<string>()
    const order = reachable
      .map((path, at) => ({ path, entries: listed[at] }))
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

  async function loadDirectory(context: WorktreeContext, relativePath: string): Promise<void> {
    const browsable = await listDirectory(context, relativePath)
    // The worktree moved on while this read was in flight: its entries belong to another tree.
    if (worktree() !== context) return
    setNodes((current) => mergeListing(current, browsable))
  }

  async function refreshMarkers(context = worktree()): Promise<void> {
    const activeScope = scope()
    if (!context || !activeScope) return
    const token = ++markerToken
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
      if (token !== markerToken || worktree()?.worktreeId !== context.worktreeId) return
      setMarkerCache(cacheStatus(markerMap(status.entries), context.generation))
      // `dev.git.status` has no cursor and the provider slices at `limit`, so
      // a worktree with more changed paths than that is silently partial: the
      // pane listed a subset and the tree dropped modification badges past it
      // with nothing said. Content search already states this, so say it here
      // too rather than presenting a partial set as the whole one.
      setStatusTruncated(status.entries.length >= GIT_STATUS_LIMIT)
    } catch {
      if (token !== markerToken || worktree()?.worktreeId !== context.worktreeId) return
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
    if (node.children.length === 0) {
      try {
        await loadDirectory(context, node.relativePath)
      } catch (reply) {
        setNotice(describeError(reply))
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
    setContextVersion((version) => version + 1)
    await currentLoad
  }

  async function searchContents(value: string): Promise<void> {
    const wanted = searchQuery(value)
    const context = worktree()
    const activeScope = scope()
    if (wanted === undefined || !context || !activeScope) {
      setContentRows([])
      setContentTruncated(false)
      setContentFailed(undefined)
      setContentQuery('')
      return
    }
    setContentQuery(wanted)
    setContentFailed(undefined)
    try {
      const page = await executeOperation<{
        items: readonly Parameters<typeof contentSearchRows>[0][number][]
        nextCursor?: string
      }>(
        props.runtime,
        activeScope,
        'dev.files.search',
        contentSearchBody(context.worktreeId, wanted),
        rootTarget(context)
      )
      setContentRows(contentSearchRows(page.items))
      setContentTruncated(page.nextCursor !== undefined)
    } catch (error) {
      // A refused search (no ripgrep on the node, a worktree that moved) says
      // what happened instead of looking like an empty result.
      setContentRows([])
      setContentTruncated(false)
      setContentFailed(describeError(error))
    }
  }

  async function openFile(node: FileTreeNode): Promise<void> {
    const context = worktree()
    if (!context || !node.identity || !props.onOpenFile) return
    props.onOpenFile({
      worktreeId: context.worktreeId,
      generation: context.generation,
      relativePath: node.relativePath,
      identity: node.identity,
      rootIdentity: context.rootIdentity,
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
      setNotice(describeError(reply))
    }
  }

  async function createFile(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const name = newName().trim()
    if (!context || !activeScope || name.length === 0) return
    if (name.includes('/') || name.includes('\\') || name.startsWith('.')) {
      setNotice('file names must be plain names without separators')
      return
    }
    try {
      await exec(context, activeScope, 'dev.files.create', {
        worktreeId: context.worktreeId,
        path: pathIn(context, name),
        kind: 'file',
        content: new TextEncoder().encode(''),
        failIfExists: true,
      })
      setCreating(false)
      setNewName('')
      await refresh()
    } catch (reply) {
      setNotice(describeError(reply))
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
      return
    }
    setConfirmDelete(undefined)
    try {
      await exec(context, activeScope, 'dev.files.delete', {
        worktreeId: context.worktreeId,
        path: pathIn(context, node.relativePath),
        expectedIdentity: node.identity,
        confirmationId: `files-delete-${node.relativePath}`,
      })
      await refresh()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  // ── Rename (#399 residue) ─────────────────────────────────────────────────

  function beginRename(node: FileTreeNode): void {
    setNotice(undefined)
    setOverwriteTarget(undefined)
    setRenaming(node.relativePath)
    setRenameValue(node.name)
  }

  /** Plain rename first: fail-if-exists, so a collision is refused with the
   *  destination named — that refusal arms the explicit overwrite confirm. */
  async function submitRename(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const from = renaming()
    const name = renameValue().trim()
    if (!context || !activeScope || !from || name.length === 0) return
    if (name.includes('/') || name.includes('\\') || name.startsWith('.')) {
      setNotice('names must be plain names without separators')
      return
    }
    const parent = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : ''
    const to = `${parent}${name}`
    try {
      await exec(context, activeScope, 'dev.files.rename', {
        worktreeId: context.worktreeId,
        from: pathIn(context, from),
        to: pathIn(context, to),
        expectedIdentity: findNode(nodes(), from)?.identity,
        failIfExists: true,
      })
      setRenaming(undefined)
      setOverwriteTarget(undefined)
      await refresh()
    } catch (reply) {
      const code = (reply as { error?: { code?: string } })?.error?.code
      if (code === 'path_collision') {
        setOverwriteTarget(to)
        setNotice(`${to} already exists — overwrite it? This replaces the destination file.`)
        return
      }
      setNotice(describeError(reply))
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
      setRenaming(undefined)
      setOverwriteTarget(undefined)
      await refresh()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  // ── Recursive delete/copy (#399 residue) ─────────────────────────────────

  /** Dry run: the plan enumerates every item (bounded, symlinks refused);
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
        setNotice(`Delete ${node.relativePath}: ${plan.steps.length} items. Confirm to delete.`)
      } catch (reply) {
        setNotice(describeError(reply))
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
        setNotice(
          `Copy ${node.relativePath} to ${destination}: ${plan.steps.length} items. Confirm to copy.`
        )
      } catch (reply) {
        setNotice(describeError(reply))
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
    try {
      await executeOperation(
        props.runtime,
        activeScope,
        pending.commitOperation,
        { planId: pending.planId, planDigest: pending.digest },
        rootTarget(context)
      )
      setNotice(undefined)
      await refresh()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  // Quick-open (#399 residue): a keyboard-first file picker (Ctrl/Cmd+P) over
  // the currently loaded paths, ranked fuzzily, opening through the same
  // onOpenFile path as tree selection. Bounded to 20 results.
  // Quick-open (#399 residue): a keyboard-first file picker (Ctrl/Cmd+P) over
  // the currently loaded paths, ranked fuzzily, opening through the same
  // onOpenFile path as tree selection. Bounded to 20 results.
  const [quickOpenOpen, setQuickOpenOpen] = createSignal(false)
  const [quickOpenQuery, setQuickOpenQuery] = createSignal('')
  // Memos: the toolbar, the result list and its empty state all read the same
  // ranking, and the flattened path list only changes when the tree does.
  // Only walked while a picker is showing; the tree changes on every expand.
  const loadedPaths = createMemo((): readonly string[] =>
    quickOpenOpen() || filter().length > 0 ? flattenPaths(nodes()) : []
  )
  const quickOpenResults = createMemo((): readonly string[] =>
    fuzzyQuickOpen(loadedPaths(), quickOpenQuery())
  )
  const filterResults = createMemo((): readonly string[] => fuzzyQuickOpen(loadedPaths(), filter()))

  // A plain search box over a list of buttons: cmdk and the Kobalte dialog it
  // sits in cost more bytes than the whole picker, for a non-modal list under
  // the toolbar. Enter opens the top match; arrows move focus through results.
  let quickOpenOpener: HTMLElement | null = null
  const [quickOpenResultsElement, setQuickOpenResultsElement] = createSignal<HTMLUListElement>()

  const [quickOpenPanel, setQuickOpenPanel] = createSignal<HTMLElement>()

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
    if (event.key !== 'Escape' || event.defaultPrevented) return
    const active = document.activeElement
    // Escape from inside the panel (or with nothing focused) returns focus to
    // the opener; from anywhere else it only dismisses.
    closeQuickOpen(
      active === null || active === document.body || quickOpenPanel()?.contains(active) === true
    )
  }
  createEffect(() => {
    if (!quickOpenOpen()) return
    document.addEventListener('pointerdown', dismissQuickOpenOutside, true)
    document.addEventListener('focusin', dismissQuickOpenOutside)
    document.addEventListener('keydown', dismissQuickOpenOnEscape)
    onCleanup(() => {
      document.removeEventListener('pointerdown', dismissQuickOpenOutside, true)
      document.removeEventListener('focusin', dismissQuickOpenOutside)
      document.removeEventListener('keydown', dismissQuickOpenOnEscape)
    })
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

  function openQuickOpenResult(relativePath: string): void {
    closeQuickOpen()
    const node = findNode(nodes(), relativePath)
    if (node) void openFile(node)
  }

  // The filter is a QUICK-OPEN jump, not a tree filter: the `<Show>` below
  // renders `fuzzyQuickOpen(loadedPaths(), filter())` whenever a query is typed,
  // so the tree rows are not on screen at all in that state. This used to also
  // build a filtered tree and a Set of every path in it on each keystroke —
  // an O(n) clone plus an O(n) set over the whole workspace, for a result that
  // was never rendered. With a query active the row list is only read for
  // `rowSlice().total`, which nothing displays while the list is hidden, so it
  // is measured from the unfiltered tree.
  const rows = createMemo(() => visibleRows(nodes(), expanded()))
  const rowGeometryModel = new RowGeometry()
  const [geometryRevision, setGeometryRevision] = createSignal(0)
  const rowGeometry = createMemo(() => {
    rowGeometryModel.replaceItems(rows().map((row) => row.node.relativePath))
    return rowGeometryModel
  })
  const treeItems = createMemo(() =>
    rows().map((row): TreeItemDescriptor => {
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
    const geometry = rowGeometry()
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

  createEffect(
    on(activeRowId, (id) => {
      if (id !== null && userFocusedRow()) revealTreeItem(id)
    })
  )

  function activateTreeItem(id: string): void {
    const node = findNode(nodes(), id)
    if (!node) return
    if (node.kind === 'directory') void toggleDirectory(node)
    else void openFile(node)
  }

  function setTreeItemExpanded(id: string, shouldExpand: boolean): void {
    const node = findNode(nodes(), id)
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

  return (
    <section
      class="dev-files"
      aria-label="Files"
      onFocusIn={() => setUserFocusedRow(true)}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
          if (event.key.toLowerCase() === 'p') {
            event.preventDefault()
            if (quickOpenOpen()) closeQuickOpen()
            else openQuickOpen()
          }
          return
        }
      }}
    >
      <Show when={contentQuery().length > 0}>
        <section class="dev-files__search" aria-label="Content search results">
          <div class="dev-files__search-head">
            <span role="status">
              {contentFailed() ?? matchSummary(contentRows(), contentTruncated())}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setFilter('')
                void searchContents('')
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
                  })
                }
              >
                <span class="dev-files__search-row">
                  <span class="dev-files__search-path">{matchLabel(row)}</span>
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
          value={filter()}
          onInput={(event) => setFilter(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            void searchContents(event.currentTarget.value)
          }}
        />
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          tooltip="Quick open (Ctrl+P)"
          data-quick-open-opener=""
          aria-label="Quick open files"
          title="Quick open (Ctrl+P)"
          onClick={() => openQuickOpen()}
        >
          <Search aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          tooltip="Refresh files"
          aria-label="Refresh files"
          onClick={() => void refresh()}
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
                    <span class="dev-files__name">{path}</span>
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <Show when={quickOpenResults().length === 0}>
            <p class="dev-terminal-muted dev-files__quickopen-empty" role="status">
              No match in loaded files. Expand more folders.
            </p>
          </Show>
        </section>
      </Show>
      <Show
        when={runtimeReady()}
        fallback={<p class="dev-empty-state">Waiting for Dev Runtime.</p>}
      >
        <Show
          when={worktree()}
          fallback={
            // The owner asked for exactly this sentence in this state — no
            // hint, no action — at the shared small text size.
            <p class="dev-empty-state dev-files__empty" role="status">
              Select a project to browse files.
            </p>
          }
        >
          <div class="dev-files__actions">
            <Show
              when={creating()}
              fallback={
                <Button type="button" variant="outline" size="sm" onClick={() => setCreating(true)}>
                  <FilePlus aria-hidden="true" />
                  New file
                </Button>
              }
            >
              <Input
                size="sm"
                class="min-w-0 flex-1"
                placeholder="new-file-name.txt"
                aria-label="New file name"
                value={newName()}
                onInput={(event) => setNewName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void createFile()
                  if (event.key === 'Escape') setCreating(false)
                }}
              />
              <Button type="button" variant="outline" size="sm" onClick={() => void createFile()}>
                Create
              </Button>
            </Show>
          </div>
          <Show when={notice()}>
            {(shown) => (
              <p class="dev-terminal-muted" role="alert">
                {shown()}
              </p>
            )}
          </Show>
          <Show when={statusTruncated()}>
            <p class="dev-terminal-muted" role="status">
              Showing the first {GIT_STATUS_LIMIT} changed paths. This worktree has more, and
              modification markers past that are not shown.
            </p>
          </Show>
          <Show
            when={filter().length === 0}
            fallback={
              <div class="dev-files__tree">
                <For each={filterResults()}>
                  {(path) => (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="w-full justify-start"
                      onClick={() => {
                        const node = findNode(nodes(), path)
                        if (node) void openFile(node)
                      }}
                    >
                      <FileTypeIcon path={path} class="dev-files__icon" />
                      <span class="dev-files__name">{path}</span>
                    </Button>
                  )}
                </For>
              </div>
            }
          >
            <Tree
              ref={attachTree}
              data-files-tree=""
              aria-label="Worktree files"
              visibleItems={treeItems()}
              activeId={activeRowId()}
              onActiveIdChange={setActiveRowId}
              onExpand={setTreeItemExpanded}
              onActivate={activateTreeItem}
              onRequestReveal={revealTreeItem}
              onRowSizeChange={queueRowMeasurement}
              onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            >
              <VirtualWindow
                class="shrink-0"
                totalSize={rowSlice().totalSize}
                offset={rowSlice().offset}
              >
                <For each={windowedRows()}>
                  {(row) => (
                    <TreeRow
                      class="h-7"
                      item={treeItemById().get(row.node.relativePath)!}
                      selected={
                        props.openPath !== undefined && row.node.relativePath === props.openPath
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
                          <Show when={markerBadge(markers().get(row.node.relativePath))}>
                            {(badge) => <span class="dev-files__badge">{badge()}</span>}
                          </Show>
                          <TreeRowActions
                            pinned={
                              renaming() === row.node.relativePath ||
                              confirmDelete() === row.node.relativePath ||
                              pendingTree()?.summary === row.node.relativePath
                            }
                          >
                            <Show when={renaming() === row.node.relativePath}>
                              <Input
                                size="sm"
                                class="min-w-0 flex-1"
                                aria-label={`Rename ${row.node.relativePath}`}
                                value={renameValue()}
                                onInput={(event) => setRenameValue(event.currentTarget.value)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') {
                                    if (overwriteTarget()) void commitOverwriteRename()
                                    else void submitRename()
                                  }
                                  if (event.key === 'Escape') {
                                    setRenaming(undefined)
                                    setOverwriteTarget(undefined)
                                  }
                                }}
                              />
                            </Show>
                            <Show
                              when={
                                props.externalOpen &&
                                !row.hasChildren &&
                                renaming() !== row.node.relativePath
                              }
                            >
                              <ActionButton
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                tooltip={(() => {
                                  const opener = props.externalOpen?.openerFor(
                                    row.node.relativePath
                                  )
                                  return opener
                                    ? `Open in ${opener.label}`
                                    : 'Open with the system default'
                                })()}
                                aria-label={`Open ${row.node.relativePath} externally`}
                                onClick={() => void openExternally(row.node)}
                              >
                                <ExternalLink aria-hidden="true" />
                              </ActionButton>
                            </Show>
                            <Show when={renaming() !== row.node.relativePath}>
                              <ActionButton
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                tooltip={`Rename ${row.node.relativePath}`}
                                aria-label={`Rename ${row.node.relativePath}`}
                                onClick={() => beginRename(row.node)}
                              >
                                <Pencil aria-hidden="true" />
                              </ActionButton>
                            </Show>
                            <Show when={row.hasChildren && renaming() !== row.node.relativePath}>
                              <ActionButton
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                tooltip={
                                  pendingTree()?.commitOperation === 'dev.files.copyTreeCommit' &&
                                  pendingTree()?.summary ===
                                    `${row.node.relativePath} → ${row.node.relativePath}-copy`
                                    ? `Confirm copy ${row.node.relativePath}`
                                    : `Copy ${row.node.relativePath}`
                                }
                                aria-label={
                                  pendingTree()?.commitOperation === 'dev.files.copyTreeCommit' &&
                                  pendingTree()?.summary ===
                                    `${row.node.relativePath} → ${row.node.relativePath}-copy`
                                    ? `Confirm copy ${row.node.relativePath}`
                                    : `Copy ${row.node.relativePath}`
                                }
                                onClick={() => void planTreeCopy(row.node)}
                              >
                                <Copy aria-hidden="true" />
                              </ActionButton>
                            </Show>
                            <Show
                              when={
                                renaming() === row.node.relativePath &&
                                overwriteTarget() !== undefined
                              }
                              fallback={
                                <Show when={renaming() !== row.node.relativePath}>
                                  {/* Delete is an icon button like Rename and Copy; the armed
                                      second step keeps a labelled Confirm. */}
                                  <Show
                                    when={
                                      confirmDelete() === row.node.relativePath ||
                                      pendingTree()?.summary === row.node.relativePath
                                    }
                                    fallback={
                                      <ActionButton
                                        type="button"
                                        variant="destructive"
                                        size="icon-sm"
                                        tooltip={`Delete ${row.node.relativePath}`}
                                        aria-label={`Delete ${row.node.relativePath}`}
                                        onClick={() => void deleteFile(row.node)}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </ActionButton>
                                    }
                                  >
                                    <Button
                                      type="button"
                                      variant="destructive"
                                      size="xs"
                                      aria-label={`Confirm delete ${row.node.relativePath}`}
                                      onClick={() => void deleteFile(row.node)}
                                    >
                                      Confirm
                                    </Button>
                                  </Show>
                                </Show>
                              }
                            >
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
                          </TreeRowActions>
                        </>
                      }
                    >
                      <span class="dev-files__name">{row.node.name}</span>
                    </TreeRow>
                  )}
                </For>
              </VirtualWindow>
            </Tree>
          </Show>
        </Show>
      </Show>
    </section>
  )
}

/** Matches the provider's page cap for `dev.git.status`. */
export const GIT_STATUS_LIMIT = 500

function flattenPaths(nodes: readonly FileTreeNode[]): readonly string[] {
  const paths: string[] = []
  for (const node of nodes) {
    if (node.kind === 'file') paths.push(node.relativePath)
    // Append in place rather than `paths.push(...recurse())`, which passes a
    // child's whole result as one call argument. Measured on this runtime the
    // spread form survives ~500k arguments and throws a RangeError by ~1M, so
    // this removes a distant ceiling rather than a routine one.
    const children = flattenPaths(node.children)
    for (const child of children) paths.push(child)
  }
  return paths
}

function findNode(nodes: readonly FileTreeNode[], relativePath: string): FileTreeNode | undefined {
  for (const node of nodes) {
    if (node.relativePath === relativePath) return node
    const child = findNode(node.children, relativePath)
    if (child) return child
  }
  return undefined
}

function describeError(reply: unknown): string {
  const error = reply as { error?: { code?: string; message?: string } }
  return `${error?.error?.code ?? 'error'}: ${error?.error?.message ?? 'operation failed'}`
}

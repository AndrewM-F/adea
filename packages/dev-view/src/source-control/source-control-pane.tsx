/*
 * Source Control pane (#399): local branch/status read model, stage/unstage,
 * explicit discard behind a confirmation dialog, a CAS local commit with
 * a validated message, fetch, paged history, and a bounded plain-text diff
 * fallback. The layout (a commit box over one Changes list with a stage box per
 * row and one for the list, hover Discard, list keys) is adapted from Terax's
 * source control panel; see NOTICE. The remote section (#423) layers GitHub push, draft-PR creation,
 * PR/check state, and update-branch — every mutation through its plan/commit
 * pair, all provider text rendered as untrusted bounded plain text.
 */
import type {
  DiffHunk,
  GitStatus,
  GitHubCheck,
  GitHubPullRequest,
  GitHubRepository,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ChevronRight, Download, GitBranch, Minus, Plus, RefreshCw, Undo2, X } from 'lucide-solid'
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

import { isMacPlatform } from '../keyboard'
import { createStore, reconcile } from 'solid-js/store'

import type { DevRuntimeService } from '../platform'
import {
  branchLabel,
  changeEntries,
  changeLabel,
  commitHint,
  listCheckState,
  moveChangeFocus,
  sentenceCase,
  type ChangeEntry,
} from './source-control-model'
import {
  aheadBehindLabel,
  checkStateLabel,
  checksLabel,
  githubNotConnectedNotice,
  pullRequestStateLabel,
  reviewDecisionLabel,
  summarizeChecks,
  truncateUntrusted,
  type CheckSummary,
} from './remote-model'
import {
  createDiffRenderModel,
  type DiffRenderModel,
  type DiffRenderOutcome,
} from './diff-render-model'
import {
  diffKeyAction,
  firstDiffPosition,
  moveDiffFocus,
  type DiffMove,
  type DiffPosition,
} from './diff-navigation'
import {
  cacheStatus,
  emptyStatusCache,
  invalidateStatus,
  pushInvalidationDecision,
  refenceStatusCache,
  type StatusCacheSnapshot,
} from '../files/status-cache'
import {
  executeOperation,
  resolveWorktreeContext,
  type WorktreeContext,
} from '../files/worktree-context'
import '../files/files-pane.css'
import { FileTypeIcon } from '../file-icons/file-icon'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@adea-ai/ui/components/ui/context-menu'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'

export type SourceControlPaneProps = Readonly<{
  runtime: DevRuntimeService
  runtimeSessionId?: string
  /**
   * The selected session's worktree, honoured over "the first ready worktree
   * on the node" so commits and staging land in the worktree the session
   * belongs to. `runtimeSessionId` above identifies the session; this is the
   * worktree it resolved to.
   */
  worktreeId?: string
}>

/** First re-check while the selected session's worktree is not ready yet; doubles up to the cap. */
const NOT_READY_RETRY_MS = 1_500
const NOT_READY_RETRY_MAX_MS = 15_000
/** Coalesces a burst of `git.statusInvalidated` pushes into one status read. */
const PUSH_INVALIDATION_DEBOUNCE_MS = 150

type GitStatusReply = GitStatus

/** Map key for a hunk's anchored bar button: group and hunk indexes. */
function hunkButtonKey(position: DiffPosition): string {
  return `${position.group}:${position.hunk}`
}

export function SourceControlPane(props: SourceControlPaneProps): JSX.Element {
  const scope = () => props.runtime.preferenceScope?.()
  const [worktree, setWorktree] = createSignal<WorktreeContext | undefined>()
  // The status cache follows the watcher lane's honesty contract (#399
  // residue): invalidation and failed refreshes turn it UNDEFINED — never a
  // stale listing labeled fresh — and only a successful dispatch through the
  // capability-checked gate repopulates it.
  const [statusCache, setStatusCache] = createSignal<StatusCacheSnapshot<GitStatusReply>>(
    emptyStatusCache(0)
  )
  const status = (): GitStatusReply | undefined => statusCache().value
  const [history, setHistory] = createSignal<
    readonly { sha: string; subject: string; authorName: string }[]
  >([])
  const [message, setMessage] = createSignal('')
  const [notice, setNotice] = createSignal<string | undefined>()
  // The row whose Discard is waiting on the confirmation dialog.
  const [discardTarget, setDiscardTarget] = createSignal<ChangeEntry | undefined>()
  // The action in flight ("commit", "fetch", "refresh", "stage"): its control shows as busy and
  // the list's stage boxes wait, so two index writes never interleave.
  const [busy, setBusy] = createSignal<string | undefined>()
  const [sections, setSections] = createSignal({ changes: true, remote: true, history: true })
  // The fetched diff page stays structural so each hunk can carry its own
  // stage/unstage affordance (#399 residue); the page's grouping and line
  // rendering run OFF the main thread through the diff render worker (#677),
  // with the typed main-thread fallback answering when the worker cannot.
  const [diffHunks, setDiffHunks] = createSignal<readonly DiffHunk[]>([])
  const [diffRendered, setDiffRendered] = createSignal<DiffRenderOutcome | undefined>()
  // Keyboard diff navigation (#677): focus is anchored on the hunk bar
  // buttons themselves (no focus-managed layout element); j/k/n/p move real
  // DOM focus between the buttons and the visual highlight follows.
  const [diffFocus, setDiffFocus] = createSignal<DiffPosition | undefined>()
  const hunkButtons = new Map<string, HTMLButtonElement>()
  onCleanup(() => hunkButtons.clear())
  function moveKeyboardFocus(move: DiffMove): void {
    const files = diffRendered()?.files
    const current = diffFocus()
    if (!files || !current || files.length === 0) return
    const next = moveDiffFocus(files, current, move)
    if (next === current) return
    setDiffFocus(next)
    hunkButtons.get(hunkButtonKey(next))?.focus()
  }
  const [diffTarget, setDiffTarget] = createSignal<string | undefined>()
  const [diffMode, setDiffMode] = createSignal<'worktree' | 'staged'>('worktree')
  const [contextVersion, bumpContextVersion] = createSignal(0)
  let diffRenderToken = 0
  const diffRenderer: DiffRenderModel = createDiffRenderModel()
  onCleanup(() => diffRenderer.dispose())

  // ── Push invalidation (M12) ─────────────────────────────────────────────────
  //
  // When the shell's watcher lane publishes `git.statusInvalidated` over the
  // authenticated event stream, this pane consumes the push through the same
  // honesty contract as the watcher itself: a same-generation tree change
  // kills the cache and repopulates through the capability-checked pull, a
  // moved generation re-resolves the context (re-fence), and the watcher's
  // own refreshed/stopped bookkeeping is ignored. Push never carries status
  // bytes, and when the event surface is absent (web non-desktop runtime)
  // the pane simply keeps generation-fenced pull.
  let disposePush: (() => void) | undefined
  let pushWired = false
  let statusTimer: ReturnType<typeof setTimeout> | undefined
  /** Coalesces a burst of invalidations (a checkout touches many paths) into one read. */
  function scheduleStatusRefresh(): void {
    if (statusTimer !== undefined) clearTimeout(statusTimer)
    statusTimer = setTimeout(() => {
      statusTimer = undefined
      void refreshStatus()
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
      if (decision === 'invalidate') scheduleStatusRefresh()
      else if (decision === 'refence') void refresh()
    })
  }
  onCleanup(() => disposePush?.())

  // Latest-wins tokens: a context load, status read or history read that a
  // newer one superseded (a session switch, a refresh, a burst of push
  // invalidations) publishes nothing, so an older reply never overwrites a
  // newer one or lands on the worktree the person switched away from.
  let loadToken = 0
  let statusToken = 0
  let historyToken = 0
  let loadedWorktreeId: string | undefined | null = null
  let currentLoad: Promise<void> = Promise.resolve()
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = NOT_READY_RETRY_MS
  onCleanup(() => {
    loadToken += 1
    statusToken += 1
    historyToken += 1
    diffRenderToken += 1
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    if (statusTimer !== undefined) clearTimeout(statusTimer)
  })

  /** Drops everything that belonged to the previous worktree. */
  function resetForWorktree(): void {
    // A status or history read still in flight for the previous worktree must
    // publish nothing: it would land in the cleared pane and, under a shared
    // generation, survive the next worktree's re-fence.
    statusToken += 1
    historyToken += 1
    if (statusTimer !== undefined) clearTimeout(statusTimer)
    statusTimer = undefined
    setWorktree(undefined)
    setStatusCache(emptyStatusCache<GitStatusReply>(0))
    setHistory([])
    setMessage('')
    setNotice(undefined)
    setDiscardTarget(undefined)
    setBusy(undefined)
    diffRenderToken += 1
    setDiffHunks([])
    setDiffRendered(undefined)
    setDiffFocus(undefined)
    setDiffTarget(undefined)
    setDiffMode('worktree')
    hunkButtons.clear()
  }

  // The context follows the selected session's worktree: the pane stays
  // mounted across a session switch, so the id is part of the source and a
  // change re-resolves (and first clears) everything the pane holds. Status
  // and history are independent reads and run together.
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
    let context: WorktreeContext | undefined
    try {
      context = await resolveWorktreeContext(props.runtime, activeScope, worktreeId)
    } catch (reply) {
      if (token !== loadToken) return
      setWorktree(undefined)
      setNotice(describeError(reply))
      return
    }
    if (token !== loadToken) return
    setWorktree(context)
    if (!context) {
      // The selected session's worktree is still being prepared: check again
      // rather than binding the pane to another worktree.
      if (worktreeId !== undefined) scheduleNotReadyRetry()
      return
    }
    retryDelay = NOT_READY_RETRY_MS
    // A re-resolved context whose generation moved is a re-fence: the old
    // cache dies with its generation before the refresh re-proves state.
    const fenced = context
    setStatusCache((current) => refenceStatusCache(current, fenced.generation))
    await Promise.all([refreshStatus(), loadHistory()])
  }

  function scheduleNotReadyRetry(): void {
    const delay = retryDelay
    retryDelay = Math.min(retryDelay * 2, NOT_READY_RETRY_MAX_MS)
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      bumpContextVersion((version) => version + 1)
    }, delay)
  }

  /** Re-resolves the context, then re-reads status and history once. */
  async function refresh(): Promise<void> {
    bumpContextVersion((version) => version + 1)
    await currentLoad
  }

  /** Runs one named action at a time; the pane shows it as busy until it settles. */
  async function run(name: string, action: () => Promise<void>): Promise<void> {
    if (busy()) return
    setBusy(name)
    try {
      await action()
    } finally {
      setBusy((current) => (current === name ? undefined : current))
    }
  }

  /** True while the pane is still bound to the worktree a read was issued for. */
  function sameWorktree(context: WorktreeContext): boolean {
    return worktree()?.worktreeId === context.worktreeId
  }

  async function refreshStatus(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    const token = ++statusToken
    try {
      const reply = await exec<GitStatusReply>(context, activeScope, 'dev.git.status', {
        worktreeId: context.worktreeId,
        limit: 500,
      })
      if (token !== statusToken || !sameWorktree(context)) return
      setStatusCache(cacheStatus(reply, context.generation))
    } catch (reply) {
      if (token !== statusToken || !sameWorktree(context)) return
      // A failed read publishes nothing: the cache goes undefined (honest
      // miss), never stale-fresh.
      setStatusCache(invalidateStatus)
      setNotice(describeError(reply))
    }
  }

  const exec = <T = unknown,>(
    context: WorktreeContext,
    activeScope: Scope,
    operation: Parameters<typeof executeOperation>[2],
    body: Record<string, unknown>
  ) => executeOperation<T>(props.runtime, activeScope, operation, body, worktreeTarget(context))

  async function stagePaths(paths: readonly string[]): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      await exec(context, activeScope, 'dev.git.stage', {
        worktreeId: context.worktreeId,
        paths: paths.map(toWorkspacePath(context)),
      })
      await refreshStatus()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  async function unstagePaths(paths: readonly string[]): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      await exec(context, activeScope, 'dev.git.unstage', {
        worktreeId: context.worktreeId,
        paths: paths.map(toWorkspacePath(context)),
      })
      await refreshStatus()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  /** Discards the confirmed row's worktree changes through the plan/commit pair. */
  async function discard(entry: ChangeEntry): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    setNotice(undefined)
    try {
      const plan = await exec<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(context, activeScope, 'dev.git.discardPlan', {
        worktreeId: context.worktreeId,
        paths: [toWorkspacePath(context)(entry.path)],
      })
      if (plan.blockers.length > 0) {
        setNotice(plan.blockers.map((blocker) => blocker.message).join('; '))
        return
      }
      await exec(context, activeScope, 'dev.git.discardCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
      if (diffTarget() === entry.path) closeDiff()
      await refreshStatus()
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  async function commitStaged(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    const current = status()
    if (!context || !activeScope || !current) return
    const trimmed = message().trim()
    if (trimmed.length === 0) {
      setNotice('A commit message is required.')
      return
    }
    try {
      await exec(context, activeScope, 'dev.git.commit', {
        worktreeId: context.worktreeId,
        message: trimmed,
        expectedIndexSha: current.indexSha,
      })
      setMessage('')
      setNotice(undefined)
      await Promise.all([refreshStatus(), loadHistory()])
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  async function fetch(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      await exec(context, activeScope, 'dev.git.fetch', {
        worktreeId: context.worktreeId,
        remoteName: 'origin',
        prune: true,
      })
      setNotice('Fetched origin.')
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  async function loadHistory(): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    const token = ++historyToken
    try {
      const page = await exec<{
        items: readonly { sha: string; subject: string; authorName: string }[]
      }>(context, activeScope, 'dev.git.history', { worktreeId: context.worktreeId, limit: 20 })
      if (token !== historyToken || !sameWorktree(context)) return
      setHistory(page.items)
    } catch (reply) {
      if (token !== historyToken || !sameWorktree(context)) return
      setNotice(describeError(reply))
    }
  }

  async function showDiff(relativePath: string, mode: 'worktree' | 'staged'): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    setDiffTarget(relativePath)
    setDiffMode(mode)
    try {
      const page = await exec<{ items: readonly DiffHunk[] }>(
        context,
        activeScope,
        'dev.git.diff',
        {
          worktreeId: context.worktreeId,
          mode,
          path: toWorkspacePath(context)(relativePath),
          limit: 2000,
        }
      )
      // The pane moved to another worktree while this read was in flight.
      if (worktree() !== context) return
      setDiffHunks(page.items)
      setDiffRendered(undefined)
      const token = ++diffRenderToken
      // The heavy grouping/rendering of the page is the worker's job; the
      // pane only states the typed outcome (worker vs main-thread fallback).
      void diffRenderer.render(page.items).then((outcome) => {
        if (token !== diffRenderToken) return
        setDiffRendered(outcome)
        setDiffFocus(firstDiffPosition(outcome.files))
      })
    } catch (reply) {
      if (worktree() !== context) return
      setDiffHunks([])
      setDiffRendered(undefined)
      setDiffFocus(undefined)
      setNotice(describeError(reply))
    }
  }

  /** Per-hunk staging (#399 residue): plan/commit a `git apply --cached`
   *  patch over exactly the selected hunk, then re-read status and the open
   *  diff so the pane shows the post-application state. */
  async function stageHunk(hunk: DiffHunk, direction: 'stage' | 'unstage'): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    try {
      const plan = await exec<{ id: string; digest: string }>(
        context,
        activeScope,
        'dev.git.hunkStagingPlan',
        {
          worktreeId: context.worktreeId,
          direction,
          hunks: [hunk],
        }
      )
      await exec(context, activeScope, 'dev.git.hunkStagingCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
      setNotice(undefined)
      await refreshStatus()
      const target = diffTarget()
      if (target) await showDiff(target, direction === 'stage' ? 'worktree' : 'staged')
    } catch (reply) {
      setNotice(describeError(reply))
    }
  }

  function closeDiff(): void {
    diffRenderToken += 1
    setDiffTarget(undefined)
    setDiffHunks([])
    setDiffRendered(undefined)
    setDiffFocus(undefined)
    hunkButtons.clear()
  }

  // Rows are reconciled by path, so a status re-read (every stage, unstage and watcher push)
  // updates a row in place: the row keeps its DOM node, and with it keyboard focus.
  const [rowStore, setRowStore] = createStore<{ items: ChangeEntry[] }>({ items: [] })
  createEffect(() => {
    const current = status()
    setRowStore('items', reconcile(current ? [...changeEntries(current)] : [], { key: 'path' }))
  })
  const rows = (): readonly ChangeEntry[] => rowStore.items
  const stagedCount = () => rows().filter((row) => row.check !== 'unchecked').length
  const listCheck = () => listCheckState(rows())
  const canCommit = () => stagedCount() > 0 && message().trim().length > 0 && !busy()

  const toggleStage = (row: ChangeEntry) =>
    run('stage', () =>
      row.check === 'checked' ? unstagePaths([row.path]) : stagePaths([row.path])
    )
  const toggleAll = () =>
    run('stage', () =>
      listCheck() === 'checked'
        ? unstagePaths(rows().map((row) => row.path))
        : stagePaths(
            rows()
              .filter((row) => row.check !== 'checked')
              .map((row) => row.path)
          )
    )
  const toggleSection = (section: keyof ReturnType<typeof sections>) =>
    setSections((current) => ({ ...current, [section]: !current[section] }))

  // List keys (adapted from Terax): the arrows walk the rows, S stages or unstages the focused
  // row and D asks to discard it. Enter and Space stay the row button's own (open the diff).
  let list: HTMLUListElement | undefined
  const rowButtons = () =>
    [...(list?.querySelectorAll<HTMLElement>('[data-sc-row]') ?? [])] as HTMLElement[]
  function onListKeyDown(event: KeyboardEvent): void {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const buttons = rowButtons()
    const index = buttons.indexOf(event.target as HTMLElement)
    if (index < 0) return
    const row = rows()[index]
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      buttons[moveChangeFocus(buttons.length, index, event.key === 'ArrowDown' ? 1 : -1)]?.focus()
    } else if (row && (event.key === 's' || event.key === 'S')) {
      event.preventDefault()
      void toggleStage(row)
    } else if (row?.discardable && (event.key === 'd' || event.key === 'D')) {
      event.preventDefault()
      setDiscardTarget(row)
    }
  }

  // A plain reactive read: a `<Show>` callback returning a string is evaluated
  // once, so the label kept the first branch after a checkout or a re-read.
  const headerLabel = (): string => {
    const current = status()
    return current ? branchLabel(current) : 'no repository state'
  }
  const hunkDirection = () => (diffMode() === 'staged' ? ('unstage' as const) : ('stage' as const))
  const commitShortcut = isMacPlatform() ? '⌘↩' : 'Ctrl+Enter'

  const remote = createRemote({
    runtime: props.runtime,
    scope,
    worktree,
    status,
    onRefresh: () => void refresh(),
  })

  return (
    <section class="dev-sc" aria-label="Source control">
      <div class="dev-sc__header">
        <GitBranch class="size-3.5 shrink-0" aria-hidden="true" />
        <strong class="dev-sc__branch" title={headerLabel()}>
          {headerLabel()}
        </strong>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Fetch from origin"
          tooltip="Fetch"
          disabled={busy() === 'fetch'}
          onClick={() => void run('fetch', fetch)}
        >
          <Download aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Refresh status"
          tooltip="Refresh"
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden="true" />
        </ActionButton>
      </div>
      <Show when={worktree()} fallback={<p class="dev-empty-state">No worktree ready yet.</p>}>
        <div class="dev-sc__commit">
          <Textarea
            variant="code"
            rows={3}
            aria-label="Commit message"
            placeholder="Commit message"
            value={message()}
            onInput={(event) => setMessage(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
              event.preventDefault()
              if (canCommit()) void run('commit', commitStaged)
            }}
          />
          <div class="dev-sc__commit-actions">
            <ActionButton
              type="button"
              size="sm"
              class="min-w-0 flex-1"
              tooltip={commitHint(stagedCount(), message().trim().length > 0, commitShortcut)}
              disabled={!canCommit()}
              onClick={() => void run('commit', commitStaged)}
            >
              Commit
            </ActionButton>
            <Show when={remote.available()}>
              <ActionButton
                type="button"
                variant="outline"
                size="sm"
                class="min-w-0 flex-1"
                tooltip={remote.pushHint()}
                disabled={!remote.canPush()}
                onClick={() => void remote.push()}
              >
                {remote.pushArmed() ? 'Confirm push' : 'Push'}
              </ActionButton>
            </Show>
          </div>
        </div>
        <Show when={notice()}>
          {(shown) => (
            <p class="dev-sc__notice" role="alert">
              {sentenceCase(shown())}
            </p>
          )}
        </Show>
        <div class="dev-sc__scroll">
          <SectionHead
            label="Changes"
            count={rows().length}
            open={sections().changes}
            onToggle={() => toggleSection('changes')}
          >
            <Show when={rows().length > 0}>
              <Checkbox
                aria-label={listCheck() === 'checked' ? 'Unstage all changes' : 'Stage all changes'}
                checked={listCheck() === 'checked'}
                indeterminate={listCheck() === 'indeterminate'}
                disabled={busy() === 'stage'}
                onChange={() => void toggleAll()}
              />
            </Show>
          </SectionHead>
          <Show when={sections().changes}>
            <Show
              when={rows().length > 0}
              fallback={
                <p class="dev-sc__empty">{status() ? 'No changes' : 'Status unavailable'}</p>
              }
            >
              <ul
                class="dev-sc__rows"
                aria-label="Changed files"
                ref={(element) => {
                  list = element
                }}
                onKeyDown={onListKeyDown}
              >
                <For each={rows()}>
                  {(row) => (
                    <ChangeRow
                      row={row}
                      selected={diffTarget() === row.path}
                      busy={busy() === 'stage'}
                      onDiff={() => void showDiff(row.path, row.diffMode)}
                      onToggleStage={() => void toggleStage(row)}
                      onDiscard={() => setDiscardTarget(row)}
                    />
                  )}
                </For>
              </ul>
            </Show>
          </Show>
          <Show when={remote.available()}>
            <SectionHead
              label="Pull request"
              open={sections().remote}
              onToggle={() => toggleSection('remote')}
            >
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Refresh remote"
                tooltip="Refresh"
                onClick={() => void remote.reload()}
              >
                <RefreshCw aria-hidden="true" />
              </ActionButton>
            </SectionHead>
            <Show when={sections().remote}>
              <RemoteBody remote={remote} />
            </Show>
          </Show>
          <SectionHead
            label="History"
            open={sections().history}
            onToggle={() => toggleSection('history')}
          >
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Load history"
              tooltip="Refresh"
              onClick={() => void loadHistory()}
            >
              <RefreshCw aria-hidden="true" />
            </ActionButton>
          </SectionHead>
          <Show when={sections().history}>
            <ul class="dev-sc__rows" aria-label="Recent commits">
              <For each={history()}>
                {(commit) => (
                  <li class="dev-sc__row dev-sc__row--plain" title={commit.sha}>
                    <span class="dev-sc__row-name">{commit.subject}</span>
                    <span class="dev-sc__row-dir">{commit.authorName}</span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
        <Show when={diffTarget()}>
          {(target) => (
            <div class="dev-sc__diff-dock">
              <div class="dev-sc__section-head">
                <span class="dev-sc__diff-title" title={target()}>
                  {target().slice(target().lastIndexOf('/') + 1)}
                </span>
                <span class="dev-sc__row-dir">
                  {diffMode() === 'staged' ? 'Staged' : 'Working tree'}
                </span>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Close diff"
                  tooltip="Close"
                  onClick={closeDiff}
                >
                  <X aria-hidden="true" />
                </ActionButton>
              </div>
              <Show
                when={diffRendered()}
                fallback={<div class="dev-sc__diff-line--meta">Rendering diff…</div>}
              >
                {(rendered) => (
                  <div
                    class="dev-sc__diff"
                    aria-label={`Diff for ${target()}`}
                    onKeyDown={(event) => {
                      const action = diffKeyAction(event)
                      if (!action || action === 'primary') return
                      // Enter already activates the focused hunk's own button.
                      event.preventDefault()
                      moveKeyboardFocus(action)
                    }}
                  >
                    <For each={rendered().files}>
                      {(group, groupIndex) => (
                        <For each={group.hunks}>
                          {(entry, hunkIndex) => {
                            const direction = hunkDirection
                            const label = () =>
                              `${direction() === 'stage' ? 'Stage' : 'Unstage'} hunk ${hunkIndex() + 1} of ${group.path}`
                            return (
                              <div
                                class={cn('dev-sc__diff-hunk', {
                                  'dev-sc__diff-hunk--focused':
                                    diffFocus()?.group === groupIndex() &&
                                    diffFocus()?.hunk === hunkIndex(),
                                })}
                              >
                                <div class="dev-sc__diff-hunk-bar">
                                  <span class="dev-sc__diff-line--meta">
                                    {`@@ -${diffHunks()[entry.index]?.oldStart ?? '?'},${diffHunks()[entry.index]?.oldLines ?? '?'} +${diffHunks()[entry.index]?.newStart ?? '?'},${diffHunks()[entry.index]?.newLines ?? '?'} @@`}
                                  </span>
                                  <ActionButton
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    ref={(element: HTMLButtonElement) => {
                                      hunkButtons.set(
                                        hunkButtonKey({ group: groupIndex(), hunk: hunkIndex() }),
                                        element
                                      )
                                    }}
                                    onFocusIn={() => {
                                      if (
                                        diffFocus()?.group !== groupIndex() ||
                                        diffFocus()?.hunk !== hunkIndex()
                                      ) {
                                        setDiffFocus({ group: groupIndex(), hunk: hunkIndex() })
                                      }
                                    }}
                                    aria-label={label()}
                                    tooltip={
                                      direction() === 'stage' ? 'Stage hunk' : 'Unstage hunk'
                                    }
                                    onClick={() => {
                                      const hunk = diffHunks()[entry.index]
                                      if (hunk) void stageHunk(hunk, direction())
                                    }}
                                  >
                                    <Show
                                      when={direction() === 'stage'}
                                      fallback={<Minus aria-hidden="true" />}
                                    >
                                      <Plus aria-hidden="true" />
                                    </Show>
                                  </ActionButton>
                                </div>
                                <For each={entry.lines}>
                                  {(line) => (
                                    <div
                                      class={cn(
                                        `dev-sc__diff-line--${line.kind === 'meta' ? 'meta' : line.kind}`
                                      )}
                                    >
                                      {line.text}
                                    </div>
                                  )}
                                </For>
                              </div>
                            )
                          }}
                        </For>
                      )}
                    </For>
                    <Show when={diffHunks().length === 0}>
                      <div class="dev-sc__diff-line--meta">No textual changes</div>
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>
      </Show>
      <AlertDialog
        open={discardTarget() !== undefined}
        onOpenChange={(open) => {
          if (!open) setDiscardTarget(undefined)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard changes?</AlertDialogTitle>
            <AlertDialogDescription>{discardTarget()?.path}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => {
                const target = discardTarget()
                setDiscardTarget(undefined)
                if (target) void run('discard', () => discard(target))
              }}
            >
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

/** A section's one-line header: a toggle with the section's name and count, then its actions. */
function SectionHead(props: {
  label: string
  count?: number
  open: boolean
  onToggle(): void
  children?: JSX.Element
}): JSX.Element {
  return (
    <div class="dev-sc__section-head">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="min-w-0 flex-1 justify-start"
        aria-expanded={props.open}
        onClick={() => props.onToggle()}
      >
        <ChevronRight
          class={cn('dev-sc__chevron', { 'dev-sc__chevron--open': props.open })}
          aria-hidden="true"
        />
        <span class="dev-sc__section-label">{props.label}</span>
        <Show when={props.count}>
          <span class="dev-sc__count">{props.count}</span>
        </Show>
      </Button>
      {props.children}
    </div>
  )
}

/**
 * One changed file: its type icon, name and folder on one line, the status letter, and the stage
 * box. Discard shows on hover or focus; the same actions are in the row's context menu.
 */
function ChangeRow(props: {
  row: ChangeEntry
  selected: boolean
  busy: boolean
  onDiff(): void
  onToggleStage(): void
  onDiscard(): void
}): JSX.Element {
  const staged = () => props.row.check === 'checked'
  return (
    <li
      class="dev-sc__row"
      data-status={props.row.code}
      data-selected={props.selected ? '' : undefined}
    >
      <ContextMenu>
        <ContextMenuTrigger class="contents">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="min-w-0 flex-1 justify-start"
            data-sc-row=""
            aria-current={props.selected ? 'true' : undefined}
            title={`${sentenceCase(changeLabel(props.row))}: ${props.row.path}`}
            onClick={() => props.onDiff()}
          >
            <FileTypeIcon path={props.row.name} class="size-4" />
            <span class="dev-sc__row-name">{props.row.name}</span>
            <Show when={props.row.directory}>
              <span class="dev-sc__row-dir">{props.row.directory}</span>
            </Show>
          </Button>
          <Show when={props.row.discardable}>
            <span class="dev-sc__row-action">
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Discard changes to ${props.row.path}`}
                tooltip="Discard"
                onClick={() => props.onDiscard()}
              >
                <Undo2 aria-hidden="true" />
              </ActionButton>
            </span>
          </Show>
          <span class="dev-sc__status" aria-hidden="true">
            {props.row.code}
          </span>
          <Checkbox
            aria-label={`${staged() ? 'Unstage' : 'Stage'} ${props.row.path}`}
            checked={staged()}
            indeterminate={props.row.check === 'indeterminate'}
            disabled={props.busy}
            onChange={() => props.onToggleStage()}
          />
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => props.onDiff()}>Open diff</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={props.busy} onSelect={() => props.onToggleStage()}>
            {staged() ? 'Unstage' : 'Stage'}
          </ContextMenuItem>
          <Show when={props.row.discardable}>
            <ContextMenuItem variant="destructive" onSelect={() => props.onDiscard()}>
              Discard changes
            </ContextMenuItem>
          </Show>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(props.row.path)}>
            Copy path
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </li>
  )
}

/*
 * Remote (#423): GitHub availability, push (plan/commit with a second-press
 * confirmation), draft-PR creation for the current branch, PR/check state,
 * and update-branch preview + explicit commit. Every provider-derived string
 * passes through `truncateUntrusted` and renders as a Solid text node —
 * check names, PR titles, and error text can never become markup or commands.
 * The state lives in `createRemote` so Push sits beside Commit while the pull
 * request reads in its own section.
 */
function createRemote(input: {
  runtime: DevRuntimeService
  scope(): ReturnType<NonNullable<DevRuntimeService['preferenceScope']>> | undefined
  worktree(): WorktreeContext | undefined
  status(): GitStatusReply | undefined
  onRefresh(): void
}) {
  const props = {
    runtime: input.runtime,
    get scope() {
      return input.scope()
    },
    get worktree() {
      return input.worktree()
    },
    get status() {
      return input.status()
    },
    onRefresh: input.onRefresh,
  }
  const [repository, setRepository] = createSignal<GitHubRepository | undefined>()
  const [pullRequest, setPullRequest] = createSignal<GitHubPullRequest | undefined>()
  const [checks, setChecks] = createSignal<readonly GitHubCheck[]>([])
  const [prBase, setPrBase] = createSignal('main')
  const [pushArmed, setPushArmed] = createSignal(false)
  const [updateArmed, setUpdateArmed] = createSignal(false)
  const [remoteNotice, setRemoteNotice] = createSignal<string | undefined>()

  // Keyed on the worktree and its repository, not on "a repository exists":
  // switching between two sessions' worktrees re-reads the remote state
  // instead of showing the previous worktree's pull request and checks.
  const remoteAvailable = () => props.worktree?.repoId !== undefined
  const remoteKey = createMemo(() => {
    const context = props.worktree
    return context?.repoId !== undefined
      ? `${context.worktreeId}\u0000${context.repoId}`
      : undefined
  })
  let remoteToken = 0
  createEffect(
    on(remoteKey, (key) => {
      const token = ++remoteToken
      setRemoteNotice(undefined)
      setRepository(undefined)
      setPullRequest(undefined)
      setChecks([])
      setPushArmed(false)
      setUpdateArmed(false)
      const activeScope = props.scope
      if (key === undefined || !activeScope) return
      void (async () => {
        try {
          await executeOperation(props.runtime, activeScope, 'dev.github.account', {})
        } catch (reply) {
          if (token === remoteToken) setRemoteNotice(describeError(reply))
          return
        }
        if (token !== remoteToken) return
        await loadRepository()
        if (token !== remoteToken) return
        await loadPullRequest()
      })()
    })
  )
  onCleanup(() => {
    remoteToken += 1
  })

  async function loadRepository(): Promise<void> {
    const token = remoteToken
    const activeScope = props.scope
    const repoId = props.worktree?.repoId
    if (!activeScope || !repoId) return
    try {
      const repo = await executeOperation<GitHubRepository>(
        props.runtime,
        activeScope,
        'dev.github.repository',
        { repoId },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      if (token !== remoteToken) return
      setRepository(repo)
      setRemoteNotice(undefined)
    } catch (reply) {
      if (token !== remoteToken) return
      setRepository(undefined)
      setRemoteNotice(describeError(reply))
    }
  }

  async function loadPullRequest(): Promise<void> {
    const token = remoteToken
    const activeScope = props.scope
    const repoId = props.worktree?.repoId
    if (!activeScope || !repoId) return
    try {
      const page = await executeOperation<{ items: readonly GitHubPullRequest[] }>(
        props.runtime,
        activeScope,
        'dev.github.pullRequests',
        { repoId, state: 'open', limit: 50 },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      if (token !== remoteToken) return
      const headRef = props.status?.headRef
      setPullRequest(page.items.find((pr) => headRef !== undefined && pr.headRef === headRef))
    } catch (reply) {
      if (token !== remoteToken) return
      setPullRequest(undefined)
      setRemoteNotice(describeError(reply))
    }
  }

  async function push(): Promise<void> {
    const activeScope = props.scope
    const context = props.worktree
    const current = props.status
    const repoId = context?.repoId
    const ref = current?.headRef
    const headSha = current?.headSha
    if (!activeScope || !context || !repoId || !ref || !headSha) return
    // Plan first, then an explicit second press on the same button commits.
    if (!pushArmed()) {
      setPushArmed(true)
      setRemoteNotice(`Select Confirm push to push ${ref}.`)
      return
    }
    setPushArmed(false)
    setRemoteNotice(undefined)
    try {
      const plan = await executeOperation<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(
        props.runtime,
        activeScope,
        'dev.github.pushPlan',
        { repoId, worktreeId: context.worktreeId, ref, expectedLocalSha: headSha },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      if (plan.blockers.length > 0) {
        setRemoteNotice(
          plan.blockers.map((blocker) => truncateUntrusted(blocker.message)).join('; ')
        )
        return
      }
      await executeOperation(
        props.runtime,
        activeScope,
        'dev.github.pushCommit',
        { planId: plan.id, planDigest: plan.digest },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      setRemoteNotice(`Pushed ${truncateUntrusted(ref)}.`)
      props.onRefresh()
    } catch (reply) {
      setRemoteNotice(describeError(reply))
    }
  }

  async function createDraftPullRequest(): Promise<void> {
    const activeScope = props.scope
    const repoId = props.worktree?.repoId
    const ref = props.status?.headRef
    if (!activeScope || !repoId || !ref) return
    const base = prBase().trim()
    if (base.length === 0 || base === ref) {
      setRemoteNotice('Choose a base branch other than the head.')
      return
    }
    try {
      const pr = await executeOperation<GitHubPullRequest>(
        props.runtime,
        activeScope,
        'dev.github.createPullRequest',
        {
          repoId,
          headRef: ref,
          baseRef: base,
          title: truncateUntrusted(ref, 200),
          body: '',
          draft: true,
        },
        { kind: 'repository', id: repoId, generation: 0 }
      )
      setPullRequest(pr)
      setRemoteNotice(
        pr.reconciled === true
          ? 'An open pull request already existed.'
          : 'Draft pull request created.'
      )
    } catch (reply) {
      setRemoteNotice(describeError(reply))
    }
  }

  async function loadChecks(): Promise<void> {
    const activeScope = props.scope
    const pr = pullRequest()
    if (!activeScope || !pr) return
    try {
      const page = await executeOperation<{ items: readonly GitHubCheck[] }>(
        props.runtime,
        activeScope,
        'dev.github.checks',
        { pullRequestId: pr.id, limit: 100 },
        { kind: 'pull_request', id: pr.id, generation: 0 }
      )
      setChecks(page.items)
    } catch (reply) {
      setRemoteNotice(describeError(reply))
    }
  }

  async function updateBranch(): Promise<void> {
    const activeScope = props.scope
    const context = props.worktree
    const pr = pullRequest()
    if (!activeScope || !context || !pr) return
    if (!updateArmed()) {
      setUpdateArmed(true)
      setRemoteNotice(`Select Confirm update to merge ${pr.baseRef} into ${pr.headRef}.`)
      return
    }
    setUpdateArmed(false)
    setRemoteNotice(undefined)
    try {
      const plan = await executeOperation<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(
        props.runtime,
        activeScope,
        'dev.github.updateBranchPlan',
        {
          pullRequestId: pr.id,
          worktreeId: context.worktreeId,
          expectedGeneration: context.generation,
          strategy: 'merge',
          expectedHeadSha: pr.headSha,
          expectedBaseSha: pr.baseSha,
        },
        { kind: 'pull_request', id: pr.id, generation: context.generation }
      )
      if (plan.blockers.length > 0) {
        setRemoteNotice(
          plan.blockers.map((blocker) => truncateUntrusted(blocker.message)).join('; ')
        )
        return
      }
      const result = await executeOperation<{ state: string; conflictedPaths?: readonly string[] }>(
        props.runtime,
        activeScope,
        'dev.github.updateBranchCommit',
        { planId: plan.id, planDigest: plan.digest },
        { kind: 'pull_request', id: pr.id, generation: context.generation }
      )
      if (result.state === 'conflicted') {
        setRemoteNotice(
          `The merge conflicted in ${(result.conflictedPaths ?? []).length === 1 ? '1 path' : `${(result.conflictedPaths ?? []).length} paths`}; abort with git merge --abort.`
        )
      } else {
        setRemoteNotice(
          result.state === 'up_to_date'
            ? 'The branch is already up to date.'
            : 'Merged the base into the branch.'
        )
      }
      props.onRefresh()
      await loadPullRequest()
    } catch (reply) {
      setRemoteNotice(describeError(reply))
    }
  }

  return {
    available: remoteAvailable,
    notice: remoteNotice,
    repository,
    pullRequest,
    checks,
    prBase,
    setPrBase,
    pushArmed,
    updateArmed,
    canPush: () => Boolean(props.status?.headRef && props.status.headSha),
    pushHint: () =>
      !props.status?.headSha
        ? 'No commits to push'
        : !props.status.headRef
          ? 'Check out a branch to push'
          : pushArmed()
            ? `Push ${truncateUntrusted(props.status.headRef)} to origin`
            : 'Push to origin',
    push,
    reload: async () => {
      await loadRepository()
      await loadPullRequest()
    },
    createDraftPullRequest,
    loadChecks,
    updateBranch,
  }
}

function RemoteBody(props: { remote: ReturnType<typeof createRemote> }): JSX.Element {
  const remote = props.remote
  const checkSummary = (): CheckSummary => summarizeChecks(remote.checks())
  return (
    <>
      <Show when={remote.notice()}>
        {(shown) => (
          <p class="dev-sc__notice" role="alert">
            {sentenceCase(shown())}
          </p>
        )}
      </Show>
      <Show
        when={remote.pullRequest()}
        fallback={
          <div class="dev-sc__actions">
            <Input
              aria-label="Base branch for the new pull request"
              placeholder="Base branch"
              value={remote.prBase()}
              onInput={(event) => remote.setPrBase(event.currentTarget.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void remote.createDraftPullRequest()}
            >
              Create draft PR
            </Button>
          </div>
        }
      >
        {(pr) => (
          <>
            <div
              class="dev-sc__row dev-sc__row--plain"
              title={(() => {
                const repo = remote.repository()
                return repo ? truncateUntrusted(repo.fullName) : undefined
              })()}
            >
              <span class="dev-sc__row-name">
                #{pr().number} {truncateUntrusted(pr().title)}
              </span>
              <span class="dev-sc__row-dir">
                {pullRequestStateLabel(pr())}
                <Show when={reviewDecisionLabel(pr().reviewDecision)}>
                  {(decision) => <>, {decision()}</>}
                </Show>
              </span>
            </div>
            <Show when={pr().aheadBehind}>
              {(aheadBehind) => (
                <div class="dev-sc__row dev-sc__row--plain">
                  <span class="dev-sc__row-dir">{aheadBehindLabel(aheadBehind())}</span>
                </div>
              )}
            </Show>
            <div class="dev-sc__row dev-sc__row--plain">
              <span class="dev-sc__row-name">{checksLabel(checkSummary())}</span>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Load checks"
                tooltip="Load checks"
                onClick={() => void remote.loadChecks()}
              >
                <RefreshCw aria-hidden="true" />
              </ActionButton>
            </div>
            <For each={remote.checks()}>
              {(check) => (
                <div class="dev-sc__row dev-sc__row--plain">
                  <span class="dev-sc__row-name" title={truncateUntrusted(check.name, 400)}>
                    {truncateUntrusted(check.name)}
                  </span>
                  <span class="dev-sc__row-dir">{checkStateLabel(check)}</span>
                </div>
              )}
            </For>
            <div class="dev-sc__actions">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void remote.updateBranch()}
              >
                {remote.updateArmed() ? 'Confirm update' : 'Update branch'}
              </Button>
            </div>
          </>
        )}
      </Show>
    </>
  )
}

const worktreeTarget = (context: WorktreeContext) => ({
  kind: 'worktree',
  id: context.worktreeId,
  generation: context.generation,
})

function toWorkspacePath(
  context: WorktreeContext
): (relativePath: string) => Record<string, unknown> {
  return (relativePath) => ({
    worktreeId: context.worktreeId,
    rootIdentity: context.rootIdentity,
    relativePath,
  })
}

function describeError(reply: unknown): string {
  const error = reply as { error?: { code?: string; message?: string } }
  const code = error?.error?.code ?? 'error'
  // GitHub is optional: a device without a signed-in `gh` says so plainly, not with the CLI's own text.
  if (code === 'unauthenticated') return githubNotConnectedNotice
  const message = truncateUntrusted(error?.error?.message ?? 'operation failed')
  return `${code}: ${message}`
}

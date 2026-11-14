/*
 * Source Control pane (#399): local branch/status read model, stage/unstage,
 * explicit discard with a per-file confirmation step, a CAS local commit with
 * a validated message, fetch, paged history, and a bounded plain-text diff
 * fallback. The remote section (#423) layers GitHub push, draft-PR creation,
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
import { Download, GitCommitHorizontal, RefreshCw } from 'lucide-solid'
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
  branchLabel,
  commitPlaceholder,
  groupStatus,
  sentenceCase,
  statusLabel,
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
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Text } from '@adea-ai/ui/components/ui/typography'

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

type StatusEntry = GitStatus['entries'][number]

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
  const [confirmDiscard, setConfirmDiscard] = createSignal<string | undefined>()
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
    setConfirmDiscard(undefined)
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

  async function discard(entry: StatusEntry): Promise<void> {
    const context = worktree()
    const activeScope = scope()
    if (!context || !activeScope) return
    // Explicit preview + confirmation: the same click position requires a
    // second press before anything destructive happens.
    if (confirmDiscard() !== entry.path.relativePath) {
      setConfirmDiscard(entry.path.relativePath)
      setNotice(`Select Confirm to discard the changes to ${entry.path.relativePath}.`)
      return
    }
    setConfirmDiscard(undefined)
    setNotice(undefined)
    try {
      const plan = await exec<{
        id: string
        digest: string
        blockers: readonly { message: string }[]
      }>(context, activeScope, 'dev.git.discardPlan', {
        worktreeId: context.worktreeId,
        paths: [toWorkspacePath(context)(entry.path.relativePath)],
      })
      if (plan.blockers.length > 0) {
        setNotice(plan.blockers.map((blocker) => blocker.message).join('; '))
        return
      }
      await exec(context, activeScope, 'dev.git.discardCommit', {
        planId: plan.id,
        planDigest: plan.digest,
      })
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
      setNotice('Fetch completed.')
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

  const grouped = () => {
    const current = status()
    if (!current) {
      return { staged: [], unstaged: [], untracked: [], conflicted: [] }
    }
    return groupStatus(current)
  }

  // A plain reactive read: a `<Show>` callback returning a string is evaluated
  // once, so the label kept the first branch after a checkout or a re-read.
  const headerLabel = (): string => {
    const current = status()
    return current ? branchLabel(current) : 'no repository state'
  }

  return (
    <section class="dev-sc" aria-label="Source control">
      <div class="dev-sc__header">
        <GitCommitHorizontal class="size-4" aria-hidden="true" />
        <strong>{headerLabel()}</strong>
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label="Refresh status"
          tooltip="Refresh the selected worktree's Git status."
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden="true" />
        </ActionButton>
        <ActionButton
          type="button"
          variant="outline"
          size="icon-sm"
          aria-label="Fetch from origin"
          tooltip="Fetch updates from the configured origin remote."
          onClick={() => void fetch()}
        >
          <Download aria-hidden="true" />
        </ActionButton>
      </div>
      <Show when={notice()}>
        {(shown) => (
          <p class="dev-sc__notice" role="alert">
            {sentenceCase(shown())}
          </p>
        )}
      </Show>
      <RemoteSection
        runtime={props.runtime}
        scope={scope()}
        worktree={worktree()}
        status={status()}
        onNotice={setNotice}
        onRefresh={() => void refresh()}
      />
      <Show when={worktree()} fallback={<p class="dev-empty-state">No worktree ready yet.</p>}>
        <div class="dev-sc__commit">
          <Textarea
            variant="code"
            aria-label="Commit message"
            placeholder={commitPlaceholder(grouped())}
            value={message()}
            onInput={(event) => setMessage(event.currentTarget.value)}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={grouped().staged.length === 0}
            onClick={() => void commitStaged()}
          >
            Commit staged
          </Button>
        </div>
        <Show when={grouped().conflicted.length > 0}>
          <Text variant="overline" class="mt-1.5 mx-2 block">
            Conflicts
          </Text>
          <For each={grouped().conflicted}>
            {(entry) => <StatusRow entry={entry} kind="conflicted" onDiff={showDiff} />}
          </For>
        </Show>
        <Text variant="overline" class="mt-1.5 mx-2 block">
          Staged
        </Text>
        <div class="dev-sc__list">
          <For each={grouped().staged}>
            {(entry) => (
              <StatusRow
                entry={entry}
                kind="staged"
                onDiff={showDiff}
                onUnstage={() => void unstagePaths([entry.path.relativePath])}
              />
            )}
          </For>
        </div>
        <Text variant="overline" class="mt-1.5 mx-2 block">
          Changes
        </Text>
        <div class="dev-sc__list">
          <For each={[...grouped().unstaged, ...grouped().untracked]}>
            {(entry) => (
              <StatusRow
                entry={entry}
                kind={entry.untracked ? 'untracked' : 'unstaged'}
                onDiff={showDiff}
                onStage={() => void stagePaths([entry.path.relativePath])}
                onDiscard={entry.untracked ? undefined : () => void discard(entry)}
                discardArmed={confirmDiscard() === entry.path.relativePath}
              />
            )}
          </For>
        </div>
        <Text variant="overline" class="mt-1.5 mx-2 block">
          History
        </Text>
        <div class="dev-sc__list">
          <For each={history()}>
            {(commit) => (
              <div class="dev-files__row">
                <span class="dev-files__name" title={commit.sha}>
                  {commit.subject} — {commit.authorName}
                </span>
              </div>
            )}
          </For>
          <div class="dev-sc__actions">
            <Button type="button" variant="outline" size="sm" onClick={() => void loadHistory()}>
              Load history
            </Button>
          </div>
        </div>
        <Show when={diffTarget()}>
          <Text variant="overline" class="mt-1.5 mx-2 block">
            Diff — {diffTarget()} ({diffMode() === 'staged' ? 'staged' : 'worktree'})
          </Text>
          <Show
            when={diffRendered()}
            fallback={<div class="dev-sc__diff-line--meta">Rendering diff…</div>}
          >
            {(rendered) => (
              <>
                <Show when={rendered().mode === 'main-thread'}>
                  <p class="dev-sc__notice" role="status">
                    Rendered on the main thread.
                  </p>
                </Show>
                <div
                  class="dev-sc__diff"
                  aria-label={`Diff for ${diffTarget()}`}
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
                        {(entry, hunkIndex) => (
                          <div
                            class={cn('dev-sc__diff-hunk', {
                              'dev-sc__diff-hunk--focused':
                                diffFocus()?.group === groupIndex() &&
                                diffFocus()?.hunk === hunkIndex(),
                            })}
                          >
                            <div class="dev-sc__diff-hunk-bar">
                              <span class="dev-sc__diff-line--meta">
                                {`hunk ${hunkIndex() + 1}: @@ -${diffHunks()[entry.index]?.oldStart ?? '?'},${diffHunks()[entry.index]?.oldLines ?? '?'} +${diffHunks()[entry.index]?.newStart ?? '?'},${diffHunks()[entry.index]?.newLines ?? '?'} @@`}
                              </span>
                              <Show
                                when={diffMode() === 'staged'}
                                fallback={
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    ref={(element) => {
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
                                    aria-label={`Stage hunk ${hunkIndex() + 1} of ${group.path}`}
                                    onClick={() => {
                                      const hunk = diffHunks()[entry.index]
                                      if (hunk) void stageHunk(hunk, 'stage')
                                    }}
                                  >
                                    Stage hunk
                                  </Button>
                                }
                              >
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  ref={(element) => {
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
                                  aria-label={`Unstage hunk ${hunkIndex() + 1} of ${group.path}`}
                                  onClick={() => {
                                    const hunk = diffHunks()[entry.index]
                                    if (hunk) void stageHunk(hunk, 'unstage')
                                  }}
                                >
                                  Unstage hunk
                                </Button>
                              </Show>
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
                        )}
                      </For>
                    )}
                  </For>
                  <Show when={diffHunks().length === 0}>
                    <div class="dev-sc__diff-line--meta">no textual changes</div>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </Show>
      </Show>
    </section>
  )
}

/*
 * Remote (#423): GitHub availability, push (plan/commit with a second-press
 * confirmation), draft-PR creation for the current branch, PR/check state,
 * and update-branch preview + explicit commit. Every provider-derived string
 * passes through `truncateUntrusted` and renders as a Solid text node —
 * check names, PR titles, and error text can never become markup or commands.
 */
function RemoteSection(props: {
  runtime: DevRuntimeService
  scope?: ReturnType<NonNullable<DevRuntimeService['preferenceScope']>>
  worktree: WorktreeContext | undefined
  status: GitStatusReply | undefined
  onNotice(message: string | undefined): void
  onRefresh(): void
}): JSX.Element {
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
      setRemoteNotice(`Select Confirm update branch to merge ${pr.baseRef} into ${pr.headRef}.`)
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

  const checkSummary = (): CheckSummary => summarizeChecks(checks())

  return (
    <Show when={remoteAvailable()}>
      <Text variant="overline" class="mt-1.5 mx-2 block">
        Remote
      </Text>
      <Show when={remoteNotice()}>
        {(shown) => (
          <p class="dev-sc__notice" role="alert">
            {sentenceCase(shown())}
          </p>
        )}
      </Show>
      <div class="dev-sc__actions">
        <Button type="button" variant="outline" size="sm" onClick={() => void loadRepository()}>
          Refresh remote
        </Button>
        <Show
          when={props.status?.headSha}
          fallback={<span class="dev-terminal-muted">no commits to push</span>}
        >
          <Button type="button" variant="outline" size="sm" onClick={() => void push()}>
            {pushArmed() ? 'Confirm push' : 'Push'}
          </Button>
        </Show>
      </div>
      <Show when={repository()}>
        {(repo) => (
          <div class="dev-files__row">
            <span class="dev-files__name">
              {truncateUntrusted(repo().fullName)} ({truncateUntrusted(repo().defaultBranch)},{' '}
              {repo().freshness})
            </span>
          </div>
        )}
      </Show>
      <Show
        when={pullRequest()}
        fallback={
          <div class="dev-sc__actions">
            <Input
              aria-label="Base branch for the new pull request"
              placeholder="base branch"
              value={prBase()}
              onInput={(event) => setPrBase(event.currentTarget.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void createDraftPullRequest()}
            >
              Create draft PR
            </Button>
          </div>
        }
      >
        {(pr) => (
          <>
            <div class="dev-files__row">
              <span class="dev-files__name">
                #{pr().number} {truncateUntrusted(pr().title)} — {pullRequestStateLabel(pr())}
                <Show when={reviewDecisionLabel(pr().reviewDecision)}>
                  {(decision) => <> — {decision()}</>}
                </Show>
              </span>
            </div>
            <Show when={pr().aheadBehind}>
              {(aheadBehind) => (
                <div class="dev-files__row">
                  <span class="dev-terminal-muted">{aheadBehindLabel(aheadBehind())}</span>
                </div>
              )}
            </Show>
            <div class="dev-files__row">
              <span class="dev-files__badge">{checksLabel(checkSummary())}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void loadChecks()}>
                Load checks
              </Button>
            </div>
            <div class="dev-sc__list">
              <For each={checks()}>
                {(check) => (
                  <div class="dev-files__row">
                    <span class="dev-files__name" title={truncateUntrusted(check.name, 400)}>
                      {truncateUntrusted(check.name)}
                    </span>
                    <span class="dev-files__badge">{checkStateLabel(check)}</span>
                  </div>
                )}
              </For>
            </div>
            <div class="dev-sc__actions">
              <Button type="button" variant="outline" size="sm" onClick={() => void updateBranch()}>
                {updateArmed() ? 'Confirm update branch' : 'Update branch (merge base)'}
              </Button>
            </div>
          </>
        )}
      </Show>
    </Show>
  )
}

function StatusRow(props: {
  entry: StatusEntry
  kind: 'staged' | 'unstaged' | 'untracked' | 'conflicted'
  onDiff(path: string, mode: 'worktree' | 'staged'): Promise<void> | void
  onStage?: () => void
  onUnstage?: () => void
  onDiscard?: () => void
  discardArmed?: boolean
}): JSX.Element {
  const code = () =>
    props.kind === 'staged'
      ? props.entry.staged
      : props.kind === 'untracked'
        ? '?'
        : props.entry.unstaged
  return (
    <div class="dev-files__row">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="min-w-0 flex-1 justify-start"
        title={`${statusLabel(code())}: ${props.entry.path.relativePath}`}
        onClick={() =>
          void props.onDiff(
            props.entry.path.relativePath,
            props.kind === 'staged' ? 'staged' : 'worktree'
          )
        }
      >
        <span class="dev-files__name">{props.entry.path.relativePath}</span>
      </Button>
      <span class="dev-files__badge">{code()}</span>
      <Show when={props.onStage}>
        <Button type="button" variant="outline" size="sm" onClick={() => props.onStage?.()}>
          Stage
        </Button>
      </Show>
      <Show when={props.onUnstage}>
        <Button type="button" variant="outline" size="sm" onClick={() => props.onUnstage?.()}>
          Unstage
        </Button>
      </Show>
      <Show when={props.onDiscard}>
        <Button type="button" variant="destructive" size="sm" onClick={() => props.onDiscard?.()}>
          {props.discardArmed ? 'Confirm' : 'Discard'}
        </Button>
      </Show>
    </div>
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

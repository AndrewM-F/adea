/*
 * The worktree context a Files or Source Control pane works in, and how it
 * follows the selected session's worktree. Both panes stay mounted across a
 * session switch and had their own copy of this: resolve the context (latest
 * wins), clear everything on a worktree change, back off while the selected
 * worktree is still being prepared, and consume the watcher lane's
 * `git.statusInvalidated` pushes through the shared decision.
 */
import type { DevReply, GitWatchSnapshot, Scope } from '@adea-ai/types/dev-runtime'
import { createEffect, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import type { DevGitStatusInvalidated, DevRuntimeService } from '../platform'
import { createLatest } from '../polling'
import { pushInvalidationDecision } from './status-cache'
import { executeOperation, resolveWorktreeContext, type WorktreeContext } from './worktree-context'

/** First re-check while the selected worktree is not ready yet; doubles up to the cap. */
const NOT_READY_RETRY_MS = 1_500
const NOT_READY_RETRY_MAX_MS = 15_000

const PEER_WATCH_INTERVAL_MS = 2_000
const PEER_WATCH_RETRY_MS = 15_000

function watchPeerWorktree(
  runtime: DevRuntimeService,
  scope: Scope,
  context: WorktreeContext,
  invalidate: (event: DevGitStatusInvalidated) => void,
  refence: () => void
): () => void {
  const { worktreeId, generation } = context
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let previous: GitWatchSnapshot | undefined
  async function poll() {
    let delay = PEER_WATCH_INTERVAL_MS
    try {
      const snapshot = await executeOperation<GitWatchSnapshot>(
        runtime,
        scope,
        'dev.git.watch',
        { worktreeId },
        { kind: 'worktree', id: worktreeId, generation }
      )
      if (!active || snapshot.worktreeId !== worktreeId || snapshot.generation !== generation)
        return
      if (snapshot.mode === 'stopped') return
      if (snapshot.mode === 'degraded') delay = PEER_WATCH_RETRY_MS
      // The host can restart and report a lower revision for the same worktree generation.
      if (
        snapshot.revision !== (previous?.revision ?? 0) ||
        (previous && previous.watcherId !== snapshot.watcherId)
      ) {
        invalidate({
          worktreeId,
          generation,
          revision: snapshot.revision,
          reason: 'tree_changed',
          directories: 'all',
        })
      }
      previous = snapshot
    } catch (failure) {
      if (!active) return
      const reply = failure as Extract<DevReply, { ok: false }> | undefined
      if (reply?.error?.code === 'stale_generation') {
        timer = setTimeout(refence, PEER_WATCH_INTERVAL_MS)
        return
      }
      if (reply?.error && !reply.error.retryable) return
      delay = PEER_WATCH_RETRY_MS
    }
    if (active) timer = setTimeout(() => void poll(), delay)
  }
  void poll()
  return () => {
    active = false
    if (timer !== undefined) clearTimeout(timer)
  }
}

export type WorktreePaneContextOptions = Readonly<{
  runtime: DevRuntimeService
  /** The selected session's worktree; undefined takes the first ready one, unless `strict`. */
  worktreeId: () => string | undefined
  /**
   * True while a session is selected: its worktree is then the only answer, and none known is
   * the not-ready state rather than the first ready worktree on the node (adea#338).
   */
  strict?: () => boolean
  /** Drops everything the pane held for the previous worktree. */
  reset: () => void
  /**
   * Reads what the pane shows for a resolved context. `previous` is the context
   * shown before this load; `isLatest` turns false once a newer load started.
   */
  load: (
    context: WorktreeContext,
    isLatest: () => boolean,
    previous: WorktreeContext | undefined
  ) => Promise<void>
  /** No ready context resolved (the pane shows its not-ready state). */
  onMissing?: () => void
  /** Resolving the context or loading it failed; the context is already cleared. */
  onError: (reply: unknown, worktreeId: string | undefined) => void
  /** A same-generation push invalidation for the shown worktree, with what it says changed. */
  onInvalidate: (event: DevGitStatusInvalidated) => void
}>

export type WorktreePaneContext = Readonly<{
  worktree: Accessor<WorktreeContext | undefined>
  /** Re-resolves the context and re-runs the load; resolves when it settles. */
  refresh: () => Promise<void>
}>

export function createWorktreePaneContext(
  options: WorktreePaneContextOptions
): WorktreePaneContext {
  const { runtime } = options
  // The panes' loads read the context they were just handed (`options.load` runs right after the
  // write, and its reads call `worktree()` again), so an untracked read sees the latest write.
  const [worktree, setWorktree] = createCurrentSignal<WorktreeContext>()
  const [version, setVersion] = createSignal(0)
  const contextLoad = createLatest()
  let loadedWorktreeId: string | undefined | null = null
  let currentLoad: Promise<void> = Promise.resolve()
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = NOT_READY_RETRY_MS
  onCleanup(() => {
    if (retryTimer !== undefined) clearTimeout(retryTimer)
  })

  // Push invalidation (M12): a same-generation tree change is the pane's to
  // re-read, a moved generation re-resolves the context (re-fence), and the
  // watcher's own refreshed/stopped bookkeeping is ignored. Push never carries
  // status bytes; with no event surface (web, non-desktop) the pane keeps
  // generation-fenced pull. The subscription follows the scope it was made for.
  let pushScopeKey: string | undefined
  let disposePush: (() => void) | undefined
  onCleanup(() => disposePush?.())
  function wirePush(
    scope: NonNullable<ReturnType<NonNullable<DevRuntimeService['preferenceScope']>>>
  ) {
    const key = `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}`
    if (key === pushScopeKey) return
    pushScopeKey = key
    disposePush?.()
    disposePush = runtime.events?.()?.on('git.statusInvalidated', scope, (event) => {
      const context = worktree()
      if (!context) return
      const decision = pushInvalidationDecision(context, event)
      if (decision === 'invalidate') options.onInvalidate(event)
      else if (decision === 'refence') void refresh()
    })
  }

  function scheduleNotReadyRetry(): void {
    const delay = retryDelay
    retryDelay = Math.min(retryDelay * 2, NOT_READY_RETRY_MAX_MS)
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      setVersion((current) => current + 1)
    }, delay)
  }

  async function loadContext(
    isLatest: () => boolean,
    worktreeId: string | undefined
  ): Promise<void> {
    const scope = runtime.preferenceScope?.()
    if (!scope || runtime.state().status !== 'ready') return
    wirePush(scope)
    if (worktreeId === undefined && options.strict?.()) {
      setWorktree(undefined)
      options.onMissing?.()
      return
    }
    try {
      const context = await resolveWorktreeContext(runtime, scope, worktreeId)
      if (!isLatest()) return
      const previous = worktree()
      setWorktree(context)
      if (!context) {
        options.onMissing?.()
        // The selected worktree is still being prepared (or is past what one
        // read covers): check again rather than binding to another worktree.
        if (worktreeId !== undefined) scheduleNotReadyRetry()
        return
      }
      retryDelay = NOT_READY_RETRY_MS
      await options.load(context, isLatest, previous)
    } catch (reply) {
      if (!isLatest()) return
      setWorktree(undefined)
      options.onError(reply, worktreeId)
    }
  }

  // A refresh waits for the load its own write starts. The effect below runs at the next flush,
  // so until then `currentLoad` is still the previous load.
  let onLoadStarted: (() => void) | undefined

  // The compute holds the worktree id, so a session switch re-resolves (and
  // first clears) everything the pane holds. Every change re-runs the load.
  createEffect(
    () => ({
      worktreeId: options.worktreeId(),
      strict: options.strict?.() ?? false,
      version: version(),
      ready: runtime.state().status === 'ready',
    }),
    ({ worktreeId }) => {
      const isLatest = contextLoad.begin()
      if (retryTimer !== undefined) clearTimeout(retryTimer)
      retryTimer = undefined
      if (worktreeId !== loadedWorktreeId) {
        loadedWorktreeId = worktreeId
        retryDelay = NOT_READY_RETRY_MS
        setWorktree(undefined)
        options.reset()
      }
      // The load reads the runtime as it is now; its state is already a dependency above.
      currentLoad = untrack(() => loadContext(isLatest, worktreeId))
      const started = onLoadStarted
      onLoadStarted = undefined
      started?.()
    }
  )

  async function refresh(): Promise<void> {
    const started = new Promise<void>((resolve) => {
      const earlier = onLoadStarted
      onLoadStarted = () => {
        earlier?.()
        resolve()
      }
    })
    setVersion((current) => current + 1)
    await started
    await currentLoad
  }

  createEffect(
    () => ({
      context: worktree(),
      scope: runtime.preferenceScope?.(),
      enabled: runtime.peerWorktreeWatch?.() === true && runtime.state().status === 'ready',
    }),
    ({ context, scope, enabled }) => {
      if (!enabled || !context || !scope) return
      return watchPeerWorktree(runtime, scope, context, options.onInvalidate, () => void refresh())
    }
  )

  return { worktree, refresh }
}

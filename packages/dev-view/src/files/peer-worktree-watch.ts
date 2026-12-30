import type { DevReply, GitWatchSnapshot, Scope } from '@adea-ai/types/dev-runtime'

import type { DevGitStatusInvalidated, DevRuntimeService } from '../platform'
import { executeOperation, type WorktreeContext } from './worktree-context'

const PEER_WATCH_INTERVAL_MS = 2_000
const PEER_WATCH_RETRY_MS = 15_000

type WatchSubscriber = Readonly<{
  invalidate: (event: DevGitStatusInvalidated) => void
  refence: () => void
}>

type SharedWatch = Readonly<{
  subscribers: Set<WatchSubscriber>
  start: () => void
  close: () => void
}>

/**
 * One poller per runtime, scope, worktree and generation. Files, Source
 * Control and every open editor watch the same checkout, so they share one
 * `dev.git.watch` poll and one visibility listener instead of one each.
 */
const watches = new WeakMap<DevRuntimeService, Map<string, SharedWatch>>()

function watchKey(scope: Scope, worktreeId: string, generation: number): string {
  return [scope.accountId, scope.workspaceId, scope.runtimeNodeId, worktreeId, generation].join(
    '\u0000'
  )
}

function forgetWatch(runtime: DevRuntimeService, key: string, watch: SharedWatch): void {
  const runtimeWatches = watches.get(runtime)
  if (runtimeWatches?.get(key) !== watch) return
  runtimeWatches.delete(key)
  if (runtimeWatches.size === 0) watches.delete(runtime)
}

function createSharedWatch(
  runtime: DevRuntimeService,
  scope: Scope,
  context: WorktreeContext,
  first: WatchSubscriber,
  onFinished: (watch: SharedWatch) => void
): SharedWatch {
  const { worktreeId, generation } = context
  const subscribers = new Set<WatchSubscriber>([first])
  // Matches polling.ts and the GitButler install poller: no timer at all while
  // the page is hidden; a visible return catches up with one immediate poll.
  const doc = typeof document !== 'undefined' ? document : undefined
  let active = true
  let finished = false
  let inFlight = false
  let previous: GitWatchSnapshot | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let timerKind: 'poll' | 'refence' | undefined
  let paused: 'poll' | 'refence' | undefined
  let catchUp = false

  const hidden = (): boolean =>
    doc !== undefined && (doc.hidden === true || doc.visibilityState === 'hidden')

  function clearTimer(): void {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    timerKind = undefined
  }

  function fanoutInvalidate(event: DevGitStatusInvalidated): void {
    for (const subscriber of Array.from(subscribers)) {
      if (!active) break
      if (!subscribers.has(subscriber)) continue
      try {
        subscriber.invalidate(event)
      } catch {
        // One subscriber's callback must not stop the shared poller or the others.
      }
    }
  }

  function fanoutRefence(): void {
    for (const subscriber of Array.from(subscribers)) {
      if (!active) break
      if (!subscribers.has(subscriber)) continue
      try {
        subscriber.refence()
      } catch {
        // One subscriber's callback must not stop the shared poller or the others.
      }
    }
  }

  function finish(): void {
    if (finished) return
    finished = true
    clearTimer()
    doc?.removeEventListener('visibilitychange', onVisibility)
    onFinished(watch)
  }

  function schedulePoll(delay: number): void {
    if (!active || finished || timer !== undefined || inFlight || hidden()) return
    timerKind = 'poll'
    timer = setTimeout(() => {
      timer = undefined
      timerKind = undefined
      void poll()
    }, delay)
  }

  function scheduleRefence(): void {
    if (!active || finished || timer !== undefined || hidden()) return
    timerKind = 'refence'
    timer = setTimeout(() => {
      timer = undefined
      timerKind = undefined
      if (!active || finished || hidden()) return
      finish()
      fanoutRefence()
    }, PEER_WATCH_INTERVAL_MS)
  }

  async function poll(): Promise<void> {
    if (!active || finished || inFlight || hidden()) return
    inFlight = true
    let delay = PEER_WATCH_INTERVAL_MS
    let outcome: 'poll' | 'refence' = 'poll'
    try {
      const snapshot = await executeOperation<GitWatchSnapshot>(
        runtime,
        scope,
        'dev.git.watch',
        { worktreeId },
        { kind: 'worktree', id: worktreeId, generation }
      )
      if (!active || finished) return
      if (snapshot.worktreeId !== worktreeId || snapshot.generation !== generation) {
        finish()
        return
      }
      if (snapshot.mode === 'stopped') {
        finish()
        return
      }
      if (snapshot.mode === 'degraded') delay = PEER_WATCH_RETRY_MS
      // The host can restart and report a lower revision for the same worktree generation.
      if (
        snapshot.revision !== (previous?.revision ?? 0) ||
        (previous && previous.watcherId !== snapshot.watcherId)
      ) {
        fanoutInvalidate({
          worktreeId,
          generation,
          revision: snapshot.revision,
          reason: 'tree_changed',
          directories: 'all',
        })
      }
      previous = snapshot
    } catch (failure) {
      if (!active || finished) return
      const reply = failure as Extract<DevReply, { ok: false }> | undefined
      if (reply?.error?.code === 'stale_generation') {
        outcome = 'refence'
      } else if (reply?.error && !reply.error.retryable) {
        finish()
        return
      } else {
        delay = PEER_WATCH_RETRY_MS
      }
    } finally {
      inFlight = false
    }
    if (!active || finished) return
    if (outcome === 'refence') {
      if (hidden()) paused = 'refence'
      else scheduleRefence()
      return
    }
    if (hidden()) {
      paused = 'poll'
      return
    }
    if (catchUp) {
      catchUp = false
      void poll()
      return
    }
    schedulePoll(delay)
  }

  function onVisibility(): void {
    if (!active || finished) return
    if (hidden()) {
      if (timerKind !== undefined) paused = timerKind
      else if (paused === undefined) paused = 'poll'
      catchUp = false
      clearTimer()
      return
    }
    const resume = paused
    paused = undefined
    if (inFlight) {
      if (resume === 'poll') catchUp = true
      else if (resume === 'refence') paused = 'refence'
      return
    }
    if (resume === 'refence') {
      catchUp = false
      scheduleRefence()
    } else if (resume === 'poll') {
      catchUp = false
      void poll()
    }
  }

  function start(): void {
    doc?.addEventListener('visibilitychange', onVisibility)
    if (hidden()) paused = 'poll'
    else void poll()
  }

  function close(): void {
    if (!active) return
    active = false
    finished = true
    clearTimer()
    doc?.removeEventListener('visibilitychange', onVisibility)
    subscribers.clear()
  }

  const watch: SharedWatch = { subscribers, start, close }
  return watch
}

/** Asks a paired machine every two seconds whether a checkout changed: it pushes no events here. */
export function watchPeerWorktree(
  runtime: DevRuntimeService,
  scope: Scope,
  context: WorktreeContext,
  invalidate: (event: DevGitStatusInvalidated) => void,
  refence: () => void
): () => void {
  const subscriber: WatchSubscriber = { invalidate, refence }
  const key = watchKey(scope, context.worktreeId, context.generation)
  const existing = watches.get(runtime)?.get(key)
  let shared: SharedWatch
  if (existing) {
    existing.subscribers.add(subscriber)
    shared = existing
  } else {
    shared = createSharedWatch(runtime, scope, context, subscriber, (finished) => {
      forgetWatch(runtime, key, finished)
    })
    const runtimeWatches = watches.get(runtime) ?? new Map<string, SharedWatch>()
    runtimeWatches.set(key, shared)
    watches.set(runtime, runtimeWatches)
    shared.start()
  }
  let subscribed = true
  return () => {
    if (!subscribed) return
    subscribed = false
    if (!shared.subscribers.delete(subscriber)) return
    if (shared.subscribers.size > 0) return
    shared.close()
    forgetWatch(runtime, key, shared)
  }
}

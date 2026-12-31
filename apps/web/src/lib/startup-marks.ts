// The renderer's startup milestones for the desktop shell's opt-in startup trace
// (ADEA_STARTUP_TRACE=1). Marks are kept in memory and sent once, in one report, when the
// workspace is ready; a shell without the trace ignores the report.
import { invoke, isDesktopRuntime } from './desktop-bridge'

const marks: { name: string; at: number }[] = []
let reported = false
const readyListeners = new Set<() => void>()
let workspaceReady = false
const READY_TIMEOUT_MS = 15_000

/** Records the first time `name` happens in this window. */
export function startupMark(name: string): void {
  if (reported || marks.some((mark) => mark.name === name)) return
  marks.push({ name, at: Math.round(performance.now()) })
}

/** A loading placeholder still on screen: the workspace is not usable yet. */
const LOADING_SELECTOR = '[aria-busy="true"], [data-slot="loading-bar"], [data-slot="spinner"]'

/**
 * Runs a task once the browser has had its first idle moment to paint the current frame.
 * A module that starts a prefetch at evaluation time otherwise competes with the loading
 * placeholder's very first paint.
 */
export function afterFirstPaint(run: () => void, timeoutMs = 750, fallbackDelayMs = 0): () => void {
  if (typeof window === 'undefined') return () => undefined
  let cancelled = false
  const runTask = () => {
    if (cancelled) return
    cancelled = true
    run()
  }
  if (typeof requestIdleCallback === 'function') {
    let timer: ReturnType<typeof setTimeout> | undefined
    const idle = requestIdleCallback(
      () => {
        if (timer !== undefined) clearTimeout(timer)
        runTask()
      },
      { timeout: timeoutMs }
    )
    // An idle callback may be suspended while the renderer is hidden.
    if (!cancelled) {
      timer = setTimeout(() => {
        if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idle)
        runTask()
      }, timeoutMs)
    }
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
      if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idle)
    }
  }
  const timer = setTimeout(runTask, fallbackDelayMs)
  return () => {
    cancelled = true
    clearTimeout(timer)
  }
}

/** Runs `listener` once the workspace is ready, or now if it already is. Returns an unsubscribe. */
export function onWorkspaceReady(listener: () => void): () => void {
  if (workspaceReady) {
    listener()
    return () => undefined
  }
  readyListeners.add(listener)
  return () => readyListeners.delete(listener)
}

/** Background work cannot depend on a workspace ever mounting or its animation frames ticking. */
function onWorkspaceReadyOrTimeout(run: () => void): () => void {
  if (workspaceReady) {
    run()
    return () => undefined
  }
  let finished = false
  const cancel = () => {
    finished = true
    stop()
    clearTimeout(timer)
  }
  const finish = () => {
    if (finished) return
    cancel()
    run()
  }
  const timer = setTimeout(finish, READY_TIMEOUT_MS)
  const stop = onWorkspaceReady(finish)
  return cancel
}

/** Resolves on the workspace-ready milestone, a bounded fallback, or disposal. */
export function whenWorkspaceReady(signal?: AbortSignal): Promise<void> {
  if (workspaceReady || signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = () => {
      stop()
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const stop = onWorkspaceReadyOrTimeout(finish)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/** Runs `run` in an idle moment after the workspace-ready milestone. Returns a cancel function. */
export function afterWorkspaceReady(run: () => void, timeoutMs = 2_000): () => void {
  let cancelPaint: (() => void) | undefined
  let cancelled = false
  const stopReady = onWorkspaceReadyOrTimeout(() => {
    if (cancelled) return
    cancelPaint = afterFirstPaint(
      () => {
        if (!cancelled) run()
      },
      timeoutMs,
      150
    )
  })
  return () => {
    cancelled = true
    stopReady()
    cancelPaint?.()
  }
}

function markWorkspaceReady(): void {
  if (workspaceReady) return
  workspaceReady = true
  for (const listener of readyListeners) {
    try {
      listener()
    } catch {
      // One listener's failure must not keep the others from running.
    }
  }
  readyListeners.clear()
}

/**
 * Marks `workspace-ready` at the first frame with no loading placeholder left in the window
 * (or after 15 s), then sends every mark to the shell. Called once the workspace has mounted.
 */
export function reportStartupWhenReady(target: Window = window): void {
  if (reported || !isDesktopRuntime()) return
  const started = performance.now()
  const check = () => {
    if (reported) return
    const busy = target.document.querySelector(LOADING_SELECTOR)
    if (busy && performance.now() - started < READY_TIMEOUT_MS) {
      target.requestAnimationFrame(check)
      return
    }
    startupMark(busy ? 'workspace-ready-timeout' : 'workspace-ready')
    reported = true
    markWorkspaceReady()
    void Promise.resolve()
      .then(() =>
        invoke('desktop_startup_marks', { marks: [...marks], now: Math.round(performance.now()) })
      )
      .catch(() => undefined)
  }
  target.requestAnimationFrame(check)
}

// Polling and latest-wins helpers shared by Dev View's panes.
//
// `createPoll` mirrors `createPoll` from `@adea-ai/ui` (same signature, same
// behaviour) so a pane can switch its import to the ui export once dev-view
// is on a ui release that ships it; this local copy then goes away.
// `createLatest` replaces the hand-rolled `++generation … if (generation !==
// current) return` guards on async reads.
import { createEffect, createSignal, getOwner, onCleanup, untrack, type Accessor } from 'solid-js'
import { isServer } from '@solidjs/web'

export type PollOptions = {
  /** Run once as soon as the poll starts, before the first interval. Default `true`. */
  immediate?: boolean
  /**
   * Keep polling while the document is hidden (a background tab, a minimised
   * window). Default `false`: a hidden page pauses, and becoming visible again
   * runs at once when an interval was missed, then resumes the schedule.
   */
  whileHidden?: boolean
}

export type Poll = {
  /** Run now, outside the schedule, and restart the interval from here. */
  refresh: () => Promise<void>
  /** Whether a run is in flight. */
  running: Accessor<boolean>
}

/**
 * A polling loop with the behaviour every hand-written one has to remember.
 *
 * - **Paused while hidden.** A background window does not wake the CPU or hit the
 *   network for data nobody can see; on return it catches up with one run.
 * - **No overlap.** The next interval is scheduled after the previous run settles,
 *   so a slow request cannot stack up behind itself.
 * - **Reactive interval.** `interval` may be an accessor; `false` (or `0`) stops the
 *   loop, and a new value reschedules it.
 * - **Owned.** It stops with the owner that created it.
 *
 * A failed run is the task's business: a rejection is caught so the loop survives,
 * and the next interval runs as usual.
 */
export function createPoll(
  task: () => unknown,
  interval: number | false | Accessor<number | false>,
  options: PollOptions = {}
): Poll {
  const [running, setRunning] = createSignal(false)
  const [hidden, setHidden] = createSignal(
    !isServer && !options.whileHidden && typeof document !== 'undefined' && document.hidden
  )
  const period = typeof interval === 'function' ? interval : () => interval
  let timer: ReturnType<typeof setTimeout> | undefined
  let missed = false
  let disposed = false
  let inFlight: Promise<void> | undefined
  let started = false
  let lastPeriod: number | false = false
  let rescheduleOnVisible = false
  let hiddenSince: number | undefined

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const schedule = () => {
    clear()
    // The interval the effect last applied, not a fresh read: schedule runs from
    // timers and the effect's apply phase, neither of which tracks.
    const ms = lastPeriod
    if (disposed || !ms || ms <= 0 || untrack(hidden)) return
    timer = setTimeout(() => {
      timer = undefined
      if (untrack(hidden)) {
        missed = true
        return
      }
      void run()
    }, ms)
  }

  const run = (): Promise<void> => {
    if (inFlight) return inFlight
    clear()
    setRunning(true)
    // The task starts synchronously; only its settling is awaited. A task that
    // throws before returning is still a settled run, never a stuck one.
    let result: unknown
    try {
      result = task()
    } catch {
      result = undefined
    }
    inFlight = Promise.resolve(result)
      .catch(() => {
        // The task reports its own failures; the loop keeps going.
      })
      .then(() => {
        inFlight = undefined
        if (!disposed) {
          setRunning(false)
          schedule()
        }
      })
    return inFlight
  }

  if (!isServer && !options.whileHidden && typeof document !== 'undefined') {
    const onVisibility = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    onCleanup(() => document.removeEventListener('visibilitychange', onVisibility))
  }

  createEffect(
    () => ({ ms: period(), isHidden: hidden() }),
    ({ ms, isHidden }) => {
      if (isServer) return
      const periodChanged = ms !== lastPeriod
      lastPeriod = ms
      if (!ms || ms <= 0) {
        clear()
        return
      }
      if (!started) {
        started = true
        if (options.immediate === false || isHidden) {
          // A start while hidden owes the immediate run to the first visible moment.
          missed = isHidden && options.immediate !== false
          if (isHidden) {
            hiddenSince ??= Date.now()
            rescheduleOnVisible = true
          } else schedule()
        } else void run()
        return
      }
      if (isHidden) {
        // No timer stays pending while hidden; returning to visible either catches up
        // with one run (`missed`) or starts the schedule again.
        clear()
        hiddenSince ??= Date.now()
        rescheduleOnVisible = true
        return
      }
      if (hiddenSince !== undefined) {
        // A hidden spell at least one interval long is owed one catch-up run.
        if (lastPeriod && Date.now() - hiddenSince >= lastPeriod) missed = true
        hiddenSince = undefined
      }
      const reschedule = periodChanged || rescheduleOnVisible
      rescheduleOnVisible = false
      if (missed) {
        missed = false
        void run()
      } else if (reschedule && !inFlight) schedule()
    }
  )

  onCleanup(() => {
    disposed = true
    clear()
  })

  return { refresh: run, running }
}

function pageVisibleNow(): boolean {
  return isServer || typeof document === 'undefined' || !document.hidden
}

function pageHiddenNow(): boolean {
  return (
    !isServer &&
    typeof document !== 'undefined' &&
    (document.hidden || document.visibilityState === 'hidden')
  )
}

/**
 * A display-only timer: it runs on a fixed cadence while the page is visible,
 * including while the page is visible with no input, and keeps no timer while
 * hidden. Returning to visible catches up with one tick, then resumes the
 * cadence.
 *
 * Returns the stop function, so a Solid owner can write
 * `onCleanup(visibleTimer(...))`.
 */
export function visibleTimer(tick: () => void, ms: number): () => void {
  if (isServer || typeof document === 'undefined') return () => undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const stop = () => {
    if (timer === undefined) return
    clearInterval(timer)
    timer = undefined
  }
  const start = () => {
    if (timer === undefined) timer = setInterval(tick, ms)
  }
  if (!pageHiddenNow()) start()
  const onVisibility = () => {
    if (pageHiddenNow()) {
      stop()
      return
    }
    if (timer !== undefined) return
    tick()
    start()
  }
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    stop()
    document.removeEventListener('visibilitychange', onVisibility)
  }
}

/**
 * Whether the page is visible, as a signal. For work that is not a poll but
 * should still wait while nobody can see it (a push-triggered re-read).
 */
export function createPageVisible(): Accessor<boolean> {
  const [visible, setVisible] = createSignal(pageVisibleNow())
  if (!isServer && typeof document !== 'undefined') {
    const onVisibility = () => setVisible(pageVisibleNow())
    document.addEventListener('visibilitychange', onVisibility)
    onCleanup(() => document.removeEventListener('visibilitychange', onVisibility))
  }
  return visible
}

/**
 * A debounced re-read for push invalidations: a burst of `schedule()` calls
 * runs `task` once, `debounceMs` after the last one. While the page is hidden
 * the run waits, and one run happens when it is visible again, however many
 * pushes arrived meanwhile (an agent editing files in the background used to
 * cost one git status per burst while nobody could see the result). Runs never
 * overlap: a push due while one is still out waits for it and is one more run.
 * In a repository where a status takes longer than the gap between pushes, each
 * push started another one: they slowed each other down, and as every reply was
 * already superseded when it landed, the pane showed nothing new until the
 * writing stopped. Owned: a pending run is dropped with the owner.
 */
export function createDebouncedRefresh(task: () => unknown, debounceMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let owed = false
  let running = false
  const visible = createPageVisible()
  // Runs from the debounce timer (no tracking scope) or from the effect below,
  // which hands in the visibility its compute read.
  const run = (isVisible: boolean = visible()) => {
    timer = undefined
    owed = running || !isVisible
    if (owed) return
    running = true
    void Promise.resolve()
      .then(task)
      .catch(() => {
        // The task reports its own failures.
      })
      .then(() => {
        running = false
        if (owed && timer === undefined) run()
      })
  }
  createEffect(visible, (isVisible) => {
    if (isVisible && owed && timer === undefined) run(isVisible)
  })
  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    owed = false
  })
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => run(), debounceMs)
  }
}

export type Latest = {
  /**
   * Starts a request and returns its guard: the guard answers `true` until a
   * later `begin()`, an `invalidate()` or the owner's cleanup makes the
   * request stale. Check it after every await before writing state.
   */
  begin: () => () => boolean
  /**
   * The guard of the request in progress, without starting a new one: for a
   * step of that request that runs on its own (it goes stale with it).
   */
  join: () => () => boolean
  /** Makes every request started so far stale (a context switch, a reset). */
  invalidate: () => void
}

/**
 * Latest-wins guard for async reads: of overlapping requests only the newest
 * may land, so a slow early reply cannot overwrite a fresh one. Created under
 * an owner, it also drops replies that arrive after the owner is disposed.
 */
export function createLatest(): Latest {
  let generation = 0
  const invalidate = () => {
    generation += 1
  }
  if (getOwner()) onCleanup(invalidate)
  return {
    begin: () => {
      const mine = ++generation
      return () => mine === generation
    },
    join: () => {
      const mine = generation
      return () => mine === generation
    },
    invalidate,
  }
}

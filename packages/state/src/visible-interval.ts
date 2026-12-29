const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

/**
 * How long without any input (pointer, key, wheel, touch or focus) before an open, visible window
 * counts as unattended. Polls and the workspace event stream then stop until the person is back:
 * an always-open desktop window must not spend the hosted database's daily query quota (Hyperdrive
 * on Workers Free, 100,000 queries a day for the whole account) all night for nobody.
 */
export const IDLE_AFTER_MS = 10 * 60_000

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus']
let lastInputAt = Date.now()
let inputTracked = false
let idleTimer: ReturnType<typeof setTimeout> | undefined
const attentionListeners = new Set<() => void>()

function notifyAttention() {
  for (const listener of attentionListeners) listener()
}

function armIdleTimer() {
  if (idleTimer !== undefined) clearTimeout(idleTimer)
  idleTimer = setTimeout(notifyAttention, IDLE_AFTER_MS + 1)
  // A pending idle check must never keep a non-browser process alive.
  ;(idleTimer as { unref?: () => void }).unref?.()
}

function trackInput() {
  // Nobody touches a server. A Cloudflare Worker has `addEventListener`, but refuses a capturing one.
  if (inputTracked || typeof document === 'undefined') return
  const target = globalThis as Partial<Pick<Window, 'addEventListener'>>
  if (typeof target.addEventListener !== 'function') return
  inputTracked = true
  const onInput = () => {
    const now = Date.now()
    const wasIdle = now - lastInputAt >= IDLE_AFTER_MS
    // Pointer moves arrive many times a second; one re-arm a second is plenty.
    if (!wasIdle && now - lastInputAt < 1_000) return
    lastInputAt = now
    armIdleTimer()
    if (wasIdle) notifyAttention()
  }
  for (const type of INPUT_EVENTS)
    target.addEventListener(type, onInput, { capture: true, passive: true })
  armIdleTimer()
}

/** Whether someone can see the page and has used it in the last {@link IDLE_AFTER_MS}. */
export function pageAttended(): boolean {
  trackInput()
  // Without input events to watch (no window) only visibility counts.
  return !hidden() && (!inputTracked || Date.now() - lastInputAt < IDLE_AFTER_MS)
}

/** Whether nobody has touched the page for {@link IDLE_AFTER_MS}, shown or covered. */
export function pageIdle(): boolean {
  trackInput()
  return inputTracked && Date.now() - lastInputAt >= IDLE_AFTER_MS
}

/**
 * `tick`, held to once every `idleMs` while the page is idle. For a poll that has to go on while
 * nobody is there (a running turn's answer is recorded by the window that follows it), at a pace
 * that a night of it does not spend the hosted database's daily quota.
 */
export function slowerWhenIdle(tick: () => void, idleMs = 30_000): () => void {
  let last = -Infinity
  return () => {
    const now = Date.now()
    if (pageIdle() && now - last < idleMs) return
    last = now
    tick()
  }
}

/**
 * Calls `listener` when the page may have become attended or unattended: it is shown or hidden,
 * input arrives after an idle spell, or an idle spell begins. Read {@link pageAttended} in it.
 * Returns the stop function.
 */
export function onAttentionChange(listener: () => void): () => void {
  trackInput()
  attentionListeners.add(listener)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', listener)
  return () => {
    attentionListeners.delete(listener)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', listener)
  }
}

/**
 * Runs `tick` every `ms` while the page is attended (visible, and used in the last
 * {@link IDLE_AFTER_MS}), and once as soon as a hidden or idle page is attended again, so what a
 * poll shows is current without reading anything while nobody is looking. A tick that
 * returns a promise holds the next ones until it settles: a slow read is never stacked under
 * another. A thrown error or a rejection is swallowed; the poll keeps its cadence and the caller
 * keeps its last state.
 *
 * Returns the stop function, so a Solid owner can write `onCleanup(visibleInterval(read, ms))`.
 */
export function visibleInterval(tick: () => unknown, ms: number): () => void {
  let running = false
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined
  const clear = () => {
    if (timer === undefined) return
    clearInterval(timer)
    timer = undefined
  }
  const run = () => {
    if (stopped || running || !pageAttended()) return
    let result: unknown
    try {
      result = tick()
    } catch {
      return
    }
    if (!(result instanceof Promise)) return
    running = true
    void result.then(
      () => {
        running = false
      },
      () => {
        running = false
      }
    )
  }
  const schedule = () => {
    if (stopped || timer !== undefined || !pageAttended()) return
    timer = setInterval(run, ms)
  }
  // A hidden or idle page keeps no timer at all: a timer that only returns early still wakes the
  // process. Attention changes re-arm it and catch up once.
  const wake = () => {
    if (stopped) return
    if (!pageAttended()) {
      clear()
      return
    }
    run()
    schedule()
  }
  schedule()
  const stopWatching = onAttentionChange(wake)
  return () => {
    stopped = true
    clear()
    stopWatching()
  }
}

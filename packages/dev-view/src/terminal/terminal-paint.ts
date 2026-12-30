// Paint and attach upkeep for the terminal pane.
//
// adea#346: after a relaunch, a pane switch now and then showed the terminal that was on show
// before, while the DOM, the focus and the typed input were all the new pane's. One xterm, one
// renderer: the picture was a frame the compositor kept from before, as the new xterm swapped its
// DOM rows for the WebGL canvas. The pane now redraws every row and asks for a fresh composite
// when WebGL takes over, when the surface shows (first fit, back from hidden or off the page) and
// when the window shows again.
//
// adea#348 (Q36): a reattached terminal replays its history from the start, and that history was
// written for the PTY's width. The replay started while the terminal font was still loading (a
// cold launch), so the grid was fitted to the fallback font's cells and wrapped the replay at the
// wrong column; the refit once the font arrived could not undo a prompt the shell had redrawn
// with cursor moves. The stream now starts once the font and the renderer are settled, after one
// more fit, and never later than a bound, so a hidden pane still attaches.
import type { Terminal } from '@xterm/xterm'

type Frames = Readonly<{
  request: (callback: () => void) => number
  cancel: (handle: number) => void
}>

type RepaintableTerminal = Pick<Terminal, 'rows' | 'refresh'> & {
  readonly element?: HTMLElement | undefined
}

/**
 * Redraws the whole grid and nudges the compositor, at most once per animation frame. The nudge
 * is a transform that changes nothing on screen, held for one frame: the surface gets a layer of
 * its own and its tiles are drawn again instead of kept.
 */
export function createTerminalRepaint(options: {
  terminal: RepaintableTerminal
  frames: Frames
  isDisposed: () => boolean
}): { request: () => void; dispose: () => void } {
  const { terminal, frames, isDisposed } = options
  let frame: number | undefined
  let nudgeFrame: number | undefined
  let nudged: HTMLElement | undefined
  const release = () => {
    nudgeFrame = undefined
    nudged?.style.removeProperty('transform')
    nudged = undefined
  }
  return {
    request(): void {
      if (frame !== undefined || isDisposed()) return
      frame = frames.request(() => {
        frame = undefined
        if (isDisposed()) return
        terminal.refresh(0, Math.max(0, terminal.rows - 1))
        const element = terminal.element
        if (!element || nudged) return
        nudged = element
        element.style.setProperty('transform', 'translateZ(0)')
        nudgeFrame = frames.request(release)
      })
    },
    dispose(): void {
      if (frame !== undefined) frames.cancel(frame)
      frame = undefined
      if (nudgeFrame !== undefined) frames.cancel(nudgeFrame)
      release()
    },
  }
}

/**
 * Coalesces a burst of synchronous notifications (xterm emits onScroll per line while output
 * floods) into one run on the next microtask, before paint. A disabled gate or disposal drops a
 * queued run.
 */
export function createTaskCoalescer(
  run: () => void,
  options: { enabled?: () => boolean } = {}
): { schedule: () => void; dispose: () => void } {
  const enabled = options.enabled
  let queued = false
  let disposed = false
  return {
    schedule(): void {
      if (queued || disposed || (enabled && !enabled())) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!disposed && (!enabled || enabled())) run()
      })
    },
    dispose(): void {
      disposed = true
      queued = false
    },
  }
}

/**
 * Holds the stream's start until each named condition is ready, or until `maxWaitMs` passed,
 * whichever is first. `start` runs once.
 */
export function createAttachGate<Condition extends string>(options: {
  waitFor: readonly Condition[]
  start: () => void
  maxWaitMs: number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}): { ready: (condition: Condition) => void; started: () => boolean; dispose: () => void } {
  const setTimer =
    options.setTimer ?? ((callback: () => void, ms: number): unknown => setTimeout(callback, ms))
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const pending = new Set(options.waitFor)
  let done = false
  let timer: unknown
  const open = () => {
    if (done) return
    done = true
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
    options.start()
  }
  if (pending.size === 0) open()
  else timer = setTimer(open, options.maxWaitMs)
  return {
    ready(condition) {
      pending.delete(condition)
      if (pending.size === 0) open()
    },
    started: () => done,
    dispose() {
      done = true
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
    },
  }
}

/** What the page holds: how many xterms and canvases, and the renderer this pane reports. */
export function describeTerminalPaint(
  document: Pick<Document, 'querySelectorAll'>,
  renderer: string
): string {
  const xterms = document.querySelectorAll('.xterm').length
  const canvases = document.querySelectorAll('.xterm canvas').length
  return `xterms=${xterms} canvases=${canvases} renderer=${renderer}`
}

/**
 * Development builds only, in the console only: the paint state when a pane shows or changes
 * renderer, for the adea#346 device check. Nothing leaves the machine; a release build logs
 * nothing.
 */
export function logTerminalPaint(
  phase: string,
  document: Pick<Document, 'querySelectorAll'> | undefined,
  renderer: string
): void {
  if (!import.meta.env?.DEV || !document) return
  console.debug(`[dev-terminal] ${phase}: ${describeTerminalPaint(document, renderer)}`)
}

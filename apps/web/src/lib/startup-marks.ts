// The renderer's startup milestones for the desktop shell's opt-in startup trace
// (ADEA_STARTUP_TRACE=1). Marks are kept in memory and sent once, in one report, when the
// workspace is ready; a shell without the trace ignores the report.
import { invoke, isDesktopRuntime } from './desktop-bridge'

const marks: { name: string; at: number }[] = []
let reported = false

/** Records the first time `name` happens in this window. */
export function startupMark(name: string): void {
  if (reported || marks.some((mark) => mark.name === name)) return
  marks.push({ name, at: Math.round(performance.now()) })
}

/** A loading placeholder still on screen: the workspace is not usable yet. */
const LOADING_SELECTOR = '[aria-busy="true"], [data-slot="loading-bar"], [data-slot="spinner"]'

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
    if (busy && performance.now() - started < 15_000) {
      target.requestAnimationFrame(check)
      return
    }
    startupMark(busy ? 'workspace-ready-timeout' : 'workspace-ready')
    reported = true
    void Promise.resolve()
      .then(() =>
        invoke('desktop_startup_marks', { marks: [...marks], now: Math.round(performance.now()) })
      )
      .catch(() => undefined)
  }
  target.requestAnimationFrame(check)
}

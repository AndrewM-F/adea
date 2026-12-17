/**
 * Agent view's Threads sidebar width: dragged on its inner edge like every other sidebar and kept
 * on this device. Pure helpers plus the browser storage read and write; the panel owns the signal.
 */

export const AGENT_THREADS_WIDTH_STORAGE_KEY = 'adea:agent-threads-width'
/** 26rem: room for a thread's messages and a job's transcript without wrapping every line. */
export const AGENT_THREADS_DEFAULT_WIDTH = 416
export const AGENT_THREADS_MIN_WIDTH = 240
export const AGENT_THREADS_MAX_WIDTH = 720

/** The widest the panel may be in a window this wide: never more than 60% of it. */
export function agentThreadsMaxWidth(viewportWidth: number): number {
  const room = Number.isFinite(viewportWidth) ? Math.floor(viewportWidth * 0.6) : Infinity
  return Math.max(AGENT_THREADS_MIN_WIDTH, Math.min(AGENT_THREADS_MAX_WIDTH, room))
}

export function clampAgentThreadsWidth(width: number, viewportWidth = Infinity): number {
  if (!Number.isFinite(width)) return AGENT_THREADS_DEFAULT_WIDTH
  return Math.round(
    Math.min(agentThreadsMaxWidth(viewportWidth), Math.max(AGENT_THREADS_MIN_WIDTH, width))
  )
}

export function readAgentThreadsWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(AGENT_THREADS_WIDTH_STORAGE_KEY))
    return stored > 0 ? clampAgentThreadsWidth(stored) : AGENT_THREADS_DEFAULT_WIDTH
  } catch {
    return AGENT_THREADS_DEFAULT_WIDTH
  }
}

export function persistAgentThreadsWidth(width: number): void {
  try {
    window.localStorage.setItem(
      AGENT_THREADS_WIDTH_STORAGE_KEY,
      String(clampAgentThreadsWidth(width))
    )
  } catch {
    // Storage blocked: the width holds for this window only.
  }
}

/**
 * Agent view's Tasks sidebar width: dragged on its inner edge like every other sidebar and kept
 * on this device. Pure helpers plus the browser storage read and write; the panel owns the signal.
 */

export const AGENT_TASKS_WIDTH_STORAGE_KEY = 'adea:agent-tasks-width'
/** The width kept while the panel was called Threads; read until the panel is resized again.
 * Remove in v0.180 (docs/specs/tasks.md). */
export const LEGACY_AGENT_TASKS_WIDTH_STORAGE_KEY = 'adea:agent-threads-width'
/** 26rem: room for a task's steps and a job's transcript without wrapping every line. */
export const AGENT_TASKS_DEFAULT_WIDTH = 416
export const AGENT_TASKS_MIN_WIDTH = 240
export const AGENT_TASKS_MAX_WIDTH = 720

/** The widest the panel may be in a window this wide: never more than 60% of it. */
export function agentTasksMaxWidth(viewportWidth: number): number {
  const room = Number.isFinite(viewportWidth) ? Math.floor(viewportWidth * 0.6) : Infinity
  return Math.max(AGENT_TASKS_MIN_WIDTH, Math.min(AGENT_TASKS_MAX_WIDTH, room))
}

export function clampAgentTasksWidth(width: number, viewportWidth = Infinity): number {
  if (!Number.isFinite(width)) return AGENT_TASKS_DEFAULT_WIDTH
  return Math.round(
    Math.min(agentTasksMaxWidth(viewportWidth), Math.max(AGENT_TASKS_MIN_WIDTH, width))
  )
}

export function readAgentTasksWidth(): number {
  try {
    const stored = Number(
      window.localStorage.getItem(AGENT_TASKS_WIDTH_STORAGE_KEY) ??
        window.localStorage.getItem(LEGACY_AGENT_TASKS_WIDTH_STORAGE_KEY)
    )
    return stored > 0 ? clampAgentTasksWidth(stored) : AGENT_TASKS_DEFAULT_WIDTH
  } catch {
    return AGENT_TASKS_DEFAULT_WIDTH
  }
}

export function persistAgentTasksWidth(width: number): void {
  try {
    window.localStorage.setItem(AGENT_TASKS_WIDTH_STORAGE_KEY, String(clampAgentTasksWidth(width)))
  } catch {
    // Storage blocked: the width holds for this window only.
  }
}

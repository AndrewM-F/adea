import { createMemo, type Accessor } from 'solid-js'

/**
 * A kept-alive view's mode that follows `mode` only while the view is shown.
 *
 * Agent view and the Kanban app share one shell, kept mounted (hidden) while
 * another view shows; its mode decides whether it renders the conversation
 * sidebar and surface or the task board alone. Following the active app while
 * hidden meant leaving Kanban for Dev or Virtual tore the board down and
 * rebuilt the whole Agent surface in the background (about 9 s at 4x CPU in a
 * 5,000-task, 500-conversation workspace). The mode now changes only when the
 * shell itself is shown in the other mode.
 */
export function createKeptViewMode<T>(showing: Accessor<boolean>, mode: Accessor<T>): Accessor<T> {
  return createMemo<T>((previous) => (showing() ? mode() : previous), mode())
}

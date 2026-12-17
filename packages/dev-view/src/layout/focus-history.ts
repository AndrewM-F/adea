/**
 * The one step of "go back" a tiling desktop keeps: Hyprland's `focuscurrentorlast` and its
 * "former workspace" (Super+Ctrl+Tab in Omarchy), tmux's last-pane and last-window. It remembers
 * the item that had focus before the current one, within one scope (a session's panes, a
 * project's tabs), so going back twice returns to where it started.
 */
export type FocusHistory = Readonly<{
  scope?: string
  current?: string
  previous?: string
}>

export const EMPTY_FOCUS_HISTORY: FocusHistory = {}

/** Records that `id` has focus in `scope`. Another scope starts over: its items are not these. */
export function noteFocus(
  history: FocusHistory,
  scope: string | undefined,
  id: string | null | undefined
): FocusHistory {
  if (scope !== history.scope) return id ? { scope, current: id } : { scope }
  if (!id || id === history.current) return history
  return { scope, current: id, previous: history.current ?? history.previous }
}

/** The item to go back to: the one before the current, while it still exists. */
export function focusBackTarget(
  history: FocusHistory,
  scope: string | undefined,
  exists: (id: string) => boolean
): string | undefined {
  if (scope !== history.scope) return undefined
  const previous = history.previous
  return previous && previous !== history.current && exists(previous) ? previous : undefined
}

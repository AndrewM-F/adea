/**
 * Which surface fills the workspace frame. Exactly one mounts: Home, the App
 * Library, or the active workspace view. Home wins over a library request in
 * the same search because the rail opens one at a time; the library still
 * shows when every app is disabled.
 */
export type WorkspaceSurface = 'home' | 'library' | 'workspace'

export function workspaceSurface(state: { home: boolean; library: boolean }): WorkspaceSurface {
  if (state.library) return 'library'
  if (state.home) return 'home'
  return 'workspace'
}

/**
 * Whether the top bar names what the open view shows (its conversation). Home, the App Library and
 * the designers cover that view, so they show no title of it.
 */
export function topBarNamesView(state: { surface: WorkspaceSurface; designer: boolean }): boolean {
  return state.surface === 'workspace' && !state.designer
}

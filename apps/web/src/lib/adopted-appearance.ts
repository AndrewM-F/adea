import type { FollowedSelection } from '@adea-ai/workspace-ui/system-theme'

let adopted: FollowedSelection | undefined

/** Records the selection about to be taken over from another window. */
export function adoptSelection(selection: FollowedSelection): void {
  adopted = selection
}

/**
 * Whether this selection is the one just taken over from another window, which already settled
 * whether to follow. It answers once, so the same choice made here later counts as a choice.
 */
export function takeAdoptedSelection(selection: FollowedSelection): boolean {
  const from = adopted
  adopted = undefined
  return (
    from?.appearance === selection.appearance &&
    from.lightThemeId === selection.lightThemeId &&
    from.darkThemeId === selection.darkThemeId
  )
}

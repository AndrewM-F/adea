/*
 * What Dev view's center shows when no session is open (adea#189, #333-#335): the host's Dev view
 * setup for a workspace with no project at all, the host's chat first run for projects that have
 * no session yet, else Dev view's own empty state. The two never compete: the setup needs zero
 * projects and the chat first run needs at least one.
 */
export type CenterEmptyChoice = 'onboarding' | 'first-run' | 'empty'

export function centerEmptyChoice(
  input: Readonly<{
    onboarding: boolean
    firstRun: boolean
    /** The projects were read at least once; before that nothing is decided. */
    loaded: boolean
    projects: readonly Readonly<{ sessions: readonly unknown[] }>[]
  }>
): CenterEmptyChoice {
  if (input.onboarding && input.loaded && input.projects.length === 0) return 'onboarding'
  if (
    input.firstRun &&
    input.projects.length > 0 &&
    input.projects.every((project) => project.sessions.length === 0)
  )
    return 'first-run'
  return 'empty'
}

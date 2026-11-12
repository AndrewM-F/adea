import { ApiClientError } from '@adea-ai/api-client'

/**
 * What restoring an archived project does, from the promotion contract only: the project row goes
 * back to active at the revision the owner saw, and its archived conversations come back with it.
 * Visibility is unchanged, so it returns for exactly the people who could see it before. A local
 * repository binding is device state that archiving from Dev removes and restore never recreates.
 */
export function restoreConsequences(): readonly string[] {
  return [
    'Returns to the sidebar with its conversations.',
    'Who can see it does not change.',
    'Re-add its repository to use it in Dev.',
  ]
}

/** Maps a refused restore to a retry the owner can act on; a stale revision is never forced. */
export function restoreFailureMessage(failure: unknown): string {
  if (failure instanceof ApiClientError) {
    if (failure.code === 'project_conflict') return 'Project changed. List refreshed.'
    if (failure.status === 404 || failure.status === 403) return 'Can’t restore this project.'
    if (failure.status === 401) return 'Sign in again to restore this project.'
  }
  return 'The project could not be restored. Try again.'
}

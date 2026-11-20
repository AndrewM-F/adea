import { ApiClientError } from '@adea-ai/api-client'
import { createEffect, createSignal, onCleanup } from 'solid-js'

/** Waits before each automatic re-read of a workspace query that failed with no data. */
const WORKSPACE_READ_RECOVERY_DELAYS_MS: readonly number[] = [1_000, 3_000]

/**
 * While a connection comes back, a workspace read can briefly be refused (401/403) or get no
 * answer before the session settles. That is not a verdict on the workspace, so it is read again
 * before any permission or session error is shown.
 */
export function recoverableWorkspaceReadError(error: unknown): boolean {
  if (error instanceof ApiClientError) return error.status === 401 || error.status === 403
  return error instanceof TypeError
}

/** The parts of a query result the recovery reads. Fields are read reactively. */
export type WorkspaceRead = Readonly<{
  error: unknown
  isLoadingError: boolean
  isSuccess: boolean
  refetch: () => unknown
}>

/**
 * Re-reads a workspace query that failed with no data, a bounded number of times.
 * `recovering()` stays true from the first recoverable failure until that query either loads
 * (which also resets the budget) or fails for good, so the view can keep a reconnecting state
 * through each in-flight re-read instead of flashing the error. A no-data refetch passes through
 * `pending`, so the episode follows the query itself rather than its current error.
 */
export function createWorkspaceReadRecovery(
  reads: () => readonly WorkspaceRead[],
  delays: readonly number[] = WORKSPACE_READ_RECOVERY_DELAYS_MS
) {
  const [recovering, setRecovering] = createSignal(false)
  let episode: WorkspaceRead | undefined
  let handledError: unknown
  let attempts = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const endEpisode = () => {
    cancel()
    episode = undefined
    handledError = undefined
    attempts = 0
    setRecovering(false)
  }

  createEffect(
    () => {
      if (episode?.isSuccess) return { ended: true } as const
      const failed = episode?.isLoadingError ? episode : reads().find((read) => read.isLoadingError)
      // Still loading, or a re-read is in flight: keep the current state.
      return failed ? ({ ended: false, failed, error: failed.error } as const) : undefined
    },
    (read) => {
      if (!read) return
      if (read.ended) {
        endEpisode()
        return
      }
      const { failed, error } = read
      if (failed !== episode) {
        endEpisode()
        episode = failed
      }
      if (error === handledError) return
      handledError = error
      cancel()
      if (!recoverableWorkspaceReadError(error) || attempts >= delays.length) {
        setRecovering(false)
        return
      }
      setRecovering(true)
      timer = setTimeout(() => {
        timer = undefined
        attempts += 1
        void failed.refetch()
      }, delays[attempts])
    }
  )
  onCleanup(cancel)

  return recovering
}

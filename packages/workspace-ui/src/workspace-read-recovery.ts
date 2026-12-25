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
 * Re-reads the workspace queries that failed with no data, a bounded number of times.
 * `recovering()` stays true from the first recoverable failure until every failed query has loaded
 * (which also resets the budget) or the budget is spent, so the view can keep a reconnecting state
 * through each in-flight re-read instead of flashing the error. A refused session fails all of the
 * workspace's queries together, so they are re-read together and share one budget: following them
 * one at a time gave each a fresh budget and a lasting refusal was never shown. A no-data refetch
 * passes through `pending`, so a round is judged once each of its queries has settled.
 */
export function createWorkspaceReadRecovery(
  reads: () => readonly WorkspaceRead[],
  delays: readonly number[] = WORKSPACE_READ_RECOVERY_DELAYS_MS
) {
  const [recovering, setRecovering] = createSignal(false)
  /** The queries that failed since the last recovery and the error each was last handled for. */
  const episode = new Map<WorkspaceRead, unknown>()
  let attempts = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  createEffect(
    () =>
      reads().map((read) => ({
        read,
        loaded: read.isSuccess,
        failed: read.isLoadingError,
        error: read.isLoadingError ? read.error : undefined,
      })),
    (current) => {
      for (const { read, loaded } of current) {
        // A query that failed and now loads means the session is back: the rest get a full budget.
        if (loaded && episode.delete(read)) attempts = 0
      }
      const failed = current.filter((entry) => entry.failed)
      const fresh = failed.filter(({ read, error }) => episode.get(read) !== error)
      if (failed.some(({ error }) => !recoverableWorkspaceReadError(error))) {
        cancel()
        setRecovering(false)
        return
      }
      // A re-read is in flight: keep the current state until the round has settled.
      if (
        current.some(
          ({ read, loaded, failed: refused }) => episode.has(read) && !loaded && !refused
        )
      )
        return
      if (!failed.length) {
        cancel()
        attempts = 0
        setRecovering(false)
        return
      }
      for (const { read, error } of fresh) episode.set(read, error)
      if (timer !== undefined) return
      if (attempts >= delays.length) {
        setRecovering(false)
        return
      }
      if (!fresh.length && attempts > 0) return
      setRecovering(true)
      timer = setTimeout(() => {
        timer = undefined
        attempts += 1
        for (const read of reads()) if (read.isLoadingError) void read.refetch()
      }, delays[attempts])
    }
  )
  onCleanup(cancel)

  return recovering
}

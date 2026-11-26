/*
 * A request from outside Source control (Home's Pull requests widget) to open
 * one pull or merge request. The host records the id, then switches to
 * Source control; the app opens it once its repository's pulls have synced.
 * One pending request at a time: a newer click replaces an older one.
 */
import { createSignal } from 'solid-js'
import type { RepoPulls } from './state'

export type PullRequestRequest = Readonly<{ pullRequestId: string; at: number }>

const [pending, setPending] = createSignal<PullRequestRequest>()

/** Asks Source control to open this pull request, now if mounted or when it next mounts. */
export function requestSourceControlPullRequest(pullRequestId: string, at = Date.now()): void {
  setPending({ pullRequestId, at })
}

/** The pull request waiting to be opened, if any. */
export const pendingPullRequest = (): PullRequestRequest | undefined => pending()

/** Drops the pending request once it is opened or cannot be found. */
export function settlePullRequestRequest(): void {
  setPending(undefined)
}

/**
 * What to do with a request: open it where its repository's pulls hold it, wait
 * while a sync that started after the request is still to finish, or drop it
 * (`missing`) once such a sync finished without it.
 */
export function resolvePullRequestRequest(
  request: PullRequestRequest,
  pulls: ReadonlyMap<string, RepoPulls>,
  sync: Readonly<{ syncing: boolean; syncedAt: number | undefined }>
): Readonly<{ pullRequestId: string; repoId: string }> | 'missing' | undefined {
  for (const [repoId, page] of pulls)
    if (page.items.some((pr) => pr.id === request.pullRequestId))
      return { pullRequestId: request.pullRequestId, repoId }
  return !sync.syncing && sync.syncedAt !== undefined && sync.syncedAt >= request.at
    ? 'missing'
    : undefined
}

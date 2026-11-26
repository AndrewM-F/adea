import { expect, test } from 'bun:test'
import { flush } from 'solid-js'
import {
  pendingPullRequest,
  requestSourceControlPullRequest,
  resolvePullRequestRequest,
  settlePullRequestRequest,
} from '../src/source-control-app/open-request'
import type { RepoPulls } from '../src/source-control-app/state'

const pulls = (entries: Record<string, string[]>): ReadonlyMap<string, RepoPulls> =>
  new Map(
    Object.entries(entries).map(([repoId, ids]) => [
      repoId,
      { items: ids.map((id) => ({ id })) as unknown as RepoPulls['items'], more: false },
    ])
  )

test('a requested pull request opens in the repository that holds it', () => {
  expect(
    resolvePullRequestRequest(
      { pullRequestId: 'gh:a#2', at: 100 },
      pulls({ r1: ['gh:a#1'], r2: ['gh:a#2'] }),
      { syncing: false, syncedAt: 50 }
    )
  ).toEqual({ pullRequestId: 'gh:a#2', repoId: 'r2' })
})

test('an unknown pull request waits for a sync after the request, then drops', () => {
  const request = { pullRequestId: 'gh:a#9', at: 100 }
  const none = pulls({ r1: ['gh:a#1'] })
  // The cached sync predates the request: wait for a fresh one.
  expect(resolvePullRequestRequest(request, none, { syncing: false, syncedAt: 50 })).toBeUndefined()
  expect(resolvePullRequestRequest(request, none, { syncing: true, syncedAt: 150 })).toBeUndefined()
  expect(resolvePullRequestRequest(request, none, { syncing: false, syncedAt: 150 })).toBe(
    'missing'
  )
})

test('a newer request replaces an older one until settled', () => {
  requestSourceControlPullRequest('gh:a#1', 1)
  requestSourceControlPullRequest('gh:a#2', 2)
  flush()
  expect(pendingPullRequest()).toEqual({ pullRequestId: 'gh:a#2', at: 2 })
  settlePullRequestRequest()
  flush()
  expect(pendingPullRequest()).toBeUndefined()
})

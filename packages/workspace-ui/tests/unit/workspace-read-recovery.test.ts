import { expect, mock, test } from 'bun:test'
import { createRoot, createSignal, flush } from 'solid-js'
import { ApiClientError } from '@adea-ai/api-client'
import {
  createWorkspaceReadRecovery,
  recoverableWorkspaceReadError,
  type WorkspaceRead,
} from '../../src/workspace-read-recovery'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A query result whose state moves like TanStack's: error -> pending on refetch -> error/success. */
function fakeQuery() {
  const [state, setState] = createSignal<
    { status: 'pending' } | { status: 'error'; error: unknown } | { status: 'success' }
  >({ status: 'pending' })
  const refetch = mock(() => setState({ status: 'pending' }))
  const read: WorkspaceRead = {
    get error() {
      const current = state()
      return current.status === 'error' ? current.error : null
    },
    get isLoadingError() {
      return state().status === 'error'
    },
    get isSuccess() {
      return state().status === 'success'
    },
    refetch,
  }
  return {
    read,
    refetch,
    fail: (error: unknown) => setState({ status: 'error', error }),
    succeed: () => setState({ status: 'success' }),
  }
}

test('only auth refusals and dropped requests are re-read', () => {
  expect(recoverableWorkspaceReadError(new ApiClientError('forbidden', 403))).toBe(true)
  expect(recoverableWorkspaceReadError(new ApiClientError('expired', 401))).toBe(true)
  expect(recoverableWorkspaceReadError(new TypeError('Failed to fetch'))).toBe(true)
  expect(recoverableWorkspaceReadError(new ApiClientError('gone', 404))).toBe(false)
  expect(recoverableWorkspaceReadError(new ApiClientError('conflict', 409))).toBe(false)
  expect(recoverableWorkspaceReadError(new Error('bug'))).toBe(false)
})

test('a lasting 403 spends the budget across pending re-reads, then is shown', async () => {
  const query = fakeQuery()
  const { recovering, dispose } = createRoot((disposeRoot) => ({
    recovering: createWorkspaceReadRecovery(() => [query.read], [5, 5]),
    dispose: disposeRoot,
  }))

  query.fail(new ApiClientError('forbidden', 403))
  flush()
  expect(recovering()).toBe(true)
  await wait(20)
  expect(query.refetch).toHaveBeenCalledTimes(1)
  // The re-read is in flight (pending): still reconnecting, not reset.
  expect(recovering()).toBe(true)

  query.fail(new ApiClientError('forbidden', 403))
  flush()
  expect(recovering()).toBe(true)
  await wait(20)
  expect(query.refetch).toHaveBeenCalledTimes(2)
  expect(recovering()).toBe(true)

  query.fail(new ApiClientError('forbidden', 403))
  flush()
  expect(recovering()).toBe(false)
  await wait(20)
  expect(query.refetch).toHaveBeenCalledTimes(2)
  dispose()
})

test('a re-read that loads ends the episode and restores the full budget', async () => {
  const query = fakeQuery()
  const { recovering, dispose } = createRoot((disposeRoot) => ({
    recovering: createWorkspaceReadRecovery(() => [query.read], [5, 5]),
    dispose: disposeRoot,
  }))

  query.fail(new ApiClientError('forbidden', 403))
  flush()
  await wait(20)
  expect(query.refetch).toHaveBeenCalledTimes(1)
  query.succeed()
  flush()
  expect(recovering()).toBe(false)

  // The next reconnect gets both re-reads again.
  query.fail(new ApiClientError('forbidden', 403))
  flush()
  expect(recovering()).toBe(true)
  await wait(20)
  query.fail(new ApiClientError('forbidden', 403))
  flush()
  expect(recovering()).toBe(true)
  await wait(20)
  expect(query.refetch).toHaveBeenCalledTimes(3)
  dispose()
})

test('a refusal that is not auth or network is shown at once', async () => {
  const query = fakeQuery()
  const { recovering, dispose } = createRoot((disposeRoot) => ({
    recovering: createWorkspaceReadRecovery(() => [query.read], [5, 5]),
    dispose: disposeRoot,
  }))
  query.fail(new ApiClientError('gone', 404))
  flush()
  expect(recovering()).toBe(false)
  await wait(20)
  expect(query.refetch).not.toHaveBeenCalled()
  dispose()
})

test('a refusal of every read at once recovers all of them, not only the first', async () => {
  const queries = [fakeQuery(), fakeQuery(), fakeQuery()]
  const { recovering, dispose } = createRoot((disposeRoot) => ({
    recovering: createWorkspaceReadRecovery(() => queries.map(({ read }) => read), [5, 5]),
    dispose: disposeRoot,
  }))
  for (const query of queries) query.fail(new ApiClientError('expired', 401))
  flush()
  expect(recovering()).toBe(true)
  await wait(20)
  // The session is back: each re-read loads.
  for (const query of queries) if (query.refetch.mock.calls.length > 0) query.succeed()
  flush()
  await wait(20)
  for (const query of queries) expect(query.refetch).toHaveBeenCalledTimes(1)
  for (const query of queries) query.succeed()
  flush()
  expect(recovering()).toBe(false)
  dispose()
})

test('a lasting refusal of every read is shown once the budget is spent', async () => {
  const queries = [fakeQuery(), fakeQuery(), fakeQuery()]
  const { recovering, dispose } = createRoot((disposeRoot) => ({
    recovering: createWorkspaceReadRecovery(() => queries.map(({ read }) => read), [5, 5]),
    dispose: disposeRoot,
  }))
  for (const query of queries) query.fail(new ApiClientError('forbidden', 403))
  flush()
  expect(recovering()).toBe(true)
  // Every re-read is refused again, as it is once the person has lost the workspace.
  for (let round = 0; round < 12; round += 1) {
    await wait(10)
    for (const query of queries)
      if (!query.read.isLoadingError) query.fail(new ApiClientError('forbidden', 403))
    flush()
  }
  expect(recovering()).toBe(false)
  for (const query of queries) expect(query.refetch).toHaveBeenCalledTimes(2)
  dispose()
})

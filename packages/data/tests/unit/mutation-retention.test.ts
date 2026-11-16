import { expect, test } from 'bun:test'
import { MutationObserver, QueryClient } from '@tanstack/solid-query'

const { WORKSPACE_QUERY_CLIENT_DEFAULTS } = await import('../../src/provider')

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

test('a settled mutation is not kept once its observer moves on', async () => {
  const queryClient = new QueryClient({ defaultOptions: WORKSPACE_QUERY_CLIENT_DEFAULTS })
  // A large response, as a mark-read's whole read-state list is.
  const observer = new MutationObserver(queryClient, {
    mutationFn: async (sequence: number) => ({
      readState: Array.from({ length: 1000 }, () => sequence),
    }),
  })
  const unsubscribe = observer.subscribe(() => undefined)
  for (let sequence = 1; sequence <= 20; sequence += 1) await observer.mutate(sequence)
  await settle()
  // Only the observer's current mutation remains; it still answers its caller.
  expect(queryClient.getMutationCache().getAll()).toHaveLength(1)
  expect(observer.getCurrentResult().data?.readState[0]).toBe(20)
  unsubscribe()
  await settle()
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0)
})

test('a pending mutation is never collected', async () => {
  const queryClient = new QueryClient({ defaultOptions: WORKSPACE_QUERY_CLIENT_DEFAULTS })
  const pending = Promise.withResolvers<string>()
  const observer = new MutationObserver(queryClient, { mutationFn: () => pending.promise })
  const done = observer.mutate()
  observer.reset()
  await settle()
  expect(queryClient.getMutationCache().getAll()).toHaveLength(1)
  pending.resolve('ok')
  await done
})

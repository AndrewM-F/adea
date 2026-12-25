import { afterEach, expect, test } from 'bun:test'
import { MutationObserver, QueryClient, onlineManager } from '@tanstack/solid-query'

const { WORKSPACE_QUERY_CLIENT_DEFAULTS } = await import('../../src/provider')

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))
afterEach(() => onlineManager.setOnline(true))

test('a save made offline fails at once instead of waiting unseen for the network', async () => {
  const queryClient = new QueryClient({ defaultOptions: WORKSPACE_QUERY_CLIENT_DEFAULTS })
  onlineManager.setOnline(false)
  const save = new MutationObserver(queryClient, {
    mutationFn: async () => {
      throw new TypeError('Failed to fetch')
    },
  })
  const outcome = save.mutate().then(
    () => 'saved',
    () => 'failed'
  )
  expect(await Promise.race([outcome, settle().then(() => 'still waiting')])).toBe('failed')
})

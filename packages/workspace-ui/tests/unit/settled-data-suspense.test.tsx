import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('solid-js/web')
const { createMemo, Suspense } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { settledConversationPage, settledData, useQuery } = await import('@adea-ai/data')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

// A view mounted after another one already loaded its queries (Virtual after Agent, a kept view
// coming back) reads them from the cache at once. Those reads must not suspend the boundary
// around the view on every later refetch: that hid the view behind its loading fallback and
// rebuilt it for each workspace event. The reads go through the workspace's own `useQuery`; with
// Solid Query's own `useQuery` the boundary falls back on each refetch.
test('reading a cached query never suspends the boundary on later refetches', async () => {
  const client = new QueryClient()
  let version = 0
  const key = ['workspaces', 'w', 'channels', 'list']
  client.setQueryData(key, { conversationAudienceEpoch: 0, version })
  let fallbacks = 0
  const Fallback = () => {
    fallbacks += 1
    return <i data-fallback />
  }
  const Reader = () => {
    const page = useQuery(() => ({
      queryKey: key,
      queryFn: async () => ({ conversationAudienceEpoch: 0, version: ++version }),
    }))
    const settled = createMemo(() => settledData(page)?.version)
    const current = createMemo(() => settledConversationPage(page, 0)?.version)
    return (
      <b data-value>
        {settled()}:{current()}
      </b>
    )
  }
  dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <Suspense fallback={<Fallback />}>
          <Reader />
        </Suspense>
      </QueryClientProvider>
    ),
    document.body
  )
  await settle()
  for (let round = 0; round < 3; round += 1) {
    await client.refetchQueries({ queryKey: key })
    await settle()
  }
  expect(fallbacks).toBe(0)
  // Still reactive: the reader follows each refetch.
  expect(document.querySelector('[data-value]')?.textContent).toBe(`${version}:${version}`)
  expect(version).toBeGreaterThan(0)
})

import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createMemo, Loading } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { settledConversationPage, settledData, useQuery } = await import('@adea-ai/data')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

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
        <Loading fallback={<Fallback />}>
          <Reader />
        </Loading>
      </QueryClientProvider>
    ),
    document.body
  )
  // Still reactive: the reader follows the mount's own refetch and each later one.
  const following = () =>
    document.querySelector('[data-value]')?.textContent === `${version}:${version}`
  await until(following, 'the reader after mounting')
  for (let round = 1; round <= 3; round += 1) {
    const before = version
    await client.refetchQueries({ queryKey: key })
    expect(version).toBe(before + 1)
    await until(following, `the reader after refetch ${round}`)
  }
  expect(fallbacks).toBe(0)
})

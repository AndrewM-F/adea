import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { useQuery } = await import('@adea-ai/data')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const { promisesSettled, until } = await import('./until')

type Bootstrap = Readonly<{ revision: number }>

/**
 * A view under a `<Loading>`, reading a query the cache already held when it mounted (the
 * workspace bootstrap is fetched before the workspace view mounts). Records every time the
 * boundary shows its fallback, which is when Solid takes the view's DOM out.
 */
async function mountView(client: InstanceType<typeof QueryClient>, fetchRevision: () => number) {
  const fallbacks: number[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const Fallback = () => {
    fallbacks.push(Date.now())
    return <p>Loading</p>
  }
  const View = () => {
    const bootstrap = useQuery(() => ({
      queryKey: ['workspaces', 'bootstrap'],
      queryFn: async (): Promise<Bootstrap> => ({ revision: fetchRevision() }),
      staleTime: 0,
    }))
    return (
      <div data-view="">
        <p>revision {bootstrap.data?.revision}</p>
      </div>
    )
  }
  dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <Loading fallback={<Fallback />}>
          <View />
        </Loading>
      </QueryClientProvider>
    ),
    root
  )
  await until(
    () => /^revision \d+$/.test(document.querySelector('[data-view]')?.textContent ?? ''),
    'the view with its data'
  )
  return { fallbacks, view: () => document.querySelector<HTMLElement>('[data-view]') }
}

test('a background refetch keeps the view mounted and its scroll position', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData<Bootstrap>(['workspaces', 'bootstrap'], { revision: 1 })
  let revision = 1
  const { fallbacks, view } = await mountView(client, () => revision)
  const shown = view()!
  shown.scrollTop = 120
  const removed: Node[] = []
  const observer = new MutationObserver((records) => {
    for (const record of records) removed.push(...record.removedNodes)
  })
  observer.observe(document.body, { childList: true, subtree: true })

  // The data going stale, a refetch, and new data arriving: none of it may suspend.
  for (const next of [2, 3, 4]) {
    revision = next
    await client.invalidateQueries({ queryKey: ['workspaces', 'bootstrap'] })
    await until(() => shown.textContent === `revision ${next}`, `revision ${next}`)
  }
  // A suspension would come from the observer's notify, which runs on a zero-delay timer.
  await promisesSettled()
  observer.disconnect()

  expect(fallbacks).toHaveLength(0)
  expect(view()).toBe(shown)
  expect(removed.filter((node) => node === shown || node.contains(shown))).toHaveLength(0)
  expect(shown.scrollTop).toBe(120)
  expect(shown.textContent).toBe('revision 4')
})

test('a query with nothing to show yet still suspends until its first data', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { fallbacks, view } = await mountView(client, () => 7)
  expect(fallbacks.length).toBeGreaterThan(0)
  expect(view()?.textContent).toBe('revision 7')
})

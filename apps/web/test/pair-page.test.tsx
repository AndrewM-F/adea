import { afterAll, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/machines/pair' })

const { render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { PairPage } = await import('../src/components/remote/machines/pair-page')

// This account has one workspace; nothing else answers.
const own = { id: '22222222-2222-4222-8222-222222222222', name: 'Home' }
const request = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) =>
  String(input instanceof Request ? input.url : input).endsWith('/api/workspaces')
    ? Response.json([own])
    : new Response('{}', { status: 503 })) as typeof fetch)

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function waitFor<T>(read: () => T | null | undefined | false, message: string): Promise<T> {
  const deadline = Date.now() + 3000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const REFUSED = 'This account is not in that workspace'
const link = new URLSearchParams({
  v: '1',
  w: '11111111-1111-4111-8111-111111111111',
  c: 'ABCD-EFGH-JKMN-PQRS',
  e: String(Math.floor(Date.now() / 1000) + 300),
})

async function open(address: string) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/machines/pair',
    component: () => (
      <RemoteShell>
        <PairPage />
      </RemoteShell>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [address] }),
  })
  await router.load()
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => <RouterProvider router={router as never} />, host)
  const close = () => {
    dispose()
    host.remove()
  }
  return { close, router }
}

const field = () => document.querySelector<HTMLInputElement>('input[name="pair-code"]')
async function type(text: string) {
  const input = field()!
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
  return waitFor(
    () => document.querySelector<HTMLButtonElement>('form button[type="submit"]:not([disabled])'),
    'Pair stays disabled'
  )
}

test("a pasted link to someone else's workspace is refused as a scanned one is", async () => {
  const { close } = await open('/machines/pair')
  await waitFor(field, 'no form')
  const pair = await type(`https://octy.test/machines/pair#${link}`)
  pair.click()
  await waitFor(() => document.body.textContent?.includes(REFUSED), 'not refused')
  close()
})

test("after a code for someone else's workspace, this account's own can still be paired", async () => {
  const { close, router } = await open(`/machines/pair#${link}`)
  // The page takes the code out of the address once it has read it.
  await waitFor(() => !router.state.location.hash && field(), 'the code was not read')
  await type('ABCD-EFGH-JKMN-PQRS')
  close()
})

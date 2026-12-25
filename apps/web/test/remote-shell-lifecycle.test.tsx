import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/dev' })

const { render } = await import('@solidjs/web')
const { createEffect, createSignal } = await import('solid-js')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { DevPage } = await import('../src/components/remote/dev-page')
const { useRemoteShell } = await import('../src/components/remote/shell/remote-shell-context')

// The pages' reads have no server here; what is under test is setting them up and taking them down.
const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function waitFor(read: () => boolean, message: string) {
  const deadline = Date.now() + 3000
  while (!read()) {
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function open(page: () => ReturnType<typeof DevPage>) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/dev',
    component: () => <RemoteShell>{page()}</RemoteShell>,
    errorComponent: ({ error }) => <p>Page crashed: {String(error)}</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/dev'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <RouterProvider router={router as never} />, host)
}

test('a page can mark its place in the navigation from an effect', async () => {
  const [waiting, setWaiting] = createSignal(true)
  let runs = 0
  await open(() => {
    const shell = useRemoteShell()
    createEffect(waiting, (on) => {
      runs += 1
      return shell.setNavBadge('tasks', on)
    })
    return <p>Tasks page</p>
  })
  await waitFor(() => runs === 1, 'the badge was not set')
  // A rerun runs the first pass's cleanup, which is where a returned value is called.
  setWaiting(false)
  await waitFor(() => runs === 2, 'the badge did not change')
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).toContain('Tasks page')
  expect(document.body.textContent).not.toContain('Page crashed')
})

test('the Dev sessions page opens and stops its timers when it closes', async () => {
  const stopped = spyOn(globalThis, 'clearInterval')
  await open(() => <DevPage />)
  await waitFor(
    () => document.body.textContent?.includes('Your Dev sessions') === true,
    'the page did not open'
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).not.toContain('Page crashed')
  const before = stopped.mock.calls.length
  dispose?.()
  dispose = undefined
  expect(stopped.mock.calls.length - before).toBeGreaterThanOrEqual(2)
  stopped.mockRestore()
})

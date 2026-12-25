import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/tasks' })

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
const { render } = await import('@solidjs/web')
const { createComponent, flush } = await import('solid-js')
const { Outlet, RouterProvider, createBrowserHistory, createRootRoute, createRoute, createRouter } =
  await import('@tanstack/solid-router')
const { RemoteBackground } = await import('../src/components/remote/offline/remote-background')
const { RemoteShellContext } = await import('../src/components/remote/shell/remote-shell-context')

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
    flush()
  }
}

test('a page the worker opened through Home leaves no Home that opens it again', async () => {
  window.history.pushState({}, '', '/home?open=%2Fapprovals%3Fat%3D1')
  const entries: string[] = []
  const push = spyOn(window.history, 'pushState').mockImplementation((_state, _title, url) => {
    entries.push(String(url))
  })
  const replace = spyOn(window.history, 'replaceState')
  const root = createRootRoute({
    component: () =>
      createComponent(RemoteShellContext, {
        value: { setNavBadge: () => undefined } as never,
        get children() {
          return [createComponent(RemoteBackground, {}), createComponent(Outlet, {})]
        },
      }),
  })
  const page = (path: string) =>
    createRoute({ getParentRoute: () => root, path, component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([page('/home'), page('/approvals')]),
    history: createBrowserHistory(),
  })
  const dispose = render(
    () => createComponent(RouterProvider, { router: router as never }),
    document.createElement('div')
  )
  await settle()
  expect(router.state.location.pathname).toBe('/approvals')
  // Pushed, it would leave `/home?open=` behind it, and Back would open the page again.
  expect(entries).toEqual([])
  expect(String(replace.mock.calls.at(-1)?.[2])).toEndWith('/approvals?at=1')
  dispose()
  push.mockRestore()
  replace.mockRestore()
})

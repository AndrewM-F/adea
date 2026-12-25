import { afterAll, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'https://octy.test/settings/notifications' })

// A browser that can have notifications and has not been asked.
spyOn(console, 'warn').mockImplementation(() => undefined)
const asked = { times: 0 }
Object.assign(window, {
  PushManager: {},
  Notification: {
    permission: 'default',
    requestPermission: async () => {
      asked.times += 1
      return 'default'
    },
  },
})
Object.defineProperty(navigator, 'serviceWorker', {
  configurable: true,
  value: Object.assign(new EventTarget(), {
    ready: new Promise(() => undefined),
    register: () => Promise.reject(new Error('No worker in this test')),
  }),
})

const { render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { NotificationsPage } = await import('../src/components/remote/settings/notifications-page')

const session = {
  user: { id: 'person', email: 'person@example.test', emailVerified: true, name: 'Person' },
  session: { id: 'session', userId: 'person', expiresAt: '2099-01-01T00:00:00.000Z' },
}
let reachable = false
const request = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
  if (!reachable) throw new TypeError('Failed to fetch')
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/auth/get-session')) return Response.json(session)
  if (url.includes('/account/push'))
    return Response.json({ platforms: ['web'], publicKey: 'AAAA', device: null })
  if (url.endsWith('/workspaces/bootstrap'))
    return Response.json({ principal: { userId: 'person', temporary: false } })
  return new Response('{}', { status: 503 })
}) as typeof fetch)

afterAll(async () => {
  request.mockRestore()
  await GlobalRegistrator.unregister()
})

async function button(name: string) {
  const deadline = Date.now() + 3000
  for (;;) {
    const found = [...document.querySelectorAll('button')].find(
      ({ textContent }) => textContent === name
    )
    if (found) return found
    if (Date.now() > deadline)
      throw new Error(`No "${name}": ${document.body.textContent?.slice(0, 400)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('notifications turn on after the page first opened without a connection', async () => {
  const root = createRootRoute({
    component: () => (
      <RemoteShell>
        <NotificationsPage />
      </RemoteShell>
    ),
  })
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  const host = document.body.appendChild(document.createElement('div'))
  const dispose = render(() => <RouterProvider router={router as never} />, host)

  const again = await button('Try again')
  reachable = true
  again.click()
  const turnOn = await button('Turn on')
  const deadline = Date.now() + 1000
  while (asked.times === 0 && Date.now() < deadline) {
    turnOn.click()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(asked.times).toBe(1)
  dispose()
})

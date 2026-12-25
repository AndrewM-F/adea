import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { HomeReadings, Reading } from '../src/components/remote/home/home-readings'
import type { RemoteBriefingRead } from '../src/lib/remote-home'

GlobalRegistrator.register({ url: 'http://localhost/home' })

const { render } = await import('@solidjs/web')
const { createSignal, flush } = await import('solid-js')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { HomeWidget } = await import('../src/components/remote/home/home-widgets')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(() => GlobalRegistrator.unregister())

test('a brief grows older on an open page, also while nothing can be read again', async () => {
  const start = Date.now()
  const [now, setNow] = createSignal(start)
  const read: RemoteBriefingRead = {
    state: 'brief',
    brief: {
      workspaceId: 'wsp_1',
      channelId: 'chn_1',
      text: 'Nothing needs you this morning.',
      createdAt: new Date(start - 10 * 60_000).toISOString(),
    },
  }
  const briefing: Reading<RemoteBriefingRead> = {
    value: () => read,
    state: () => 'stale',
    busy: () => false,
    readAt: () => start,
    error: () => undefined,
    refresh: () => undefined,
  }
  const home = { briefing, now } as unknown as HomeReadings
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/home',
    component: () => <HomeWidget id="briefing" size="full" home={home} />,
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/home'] }),
  })
  await router.load()
  dispose = render(() => <RouterProvider router={router as never} />, document.body)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(document.body.textContent).toContain('10 min. ago')
  expect(document.body.textContent).toContain('from just now')
  setNow(start + 26 * 3_600_000)
  flush()
  expect(document.body.textContent).toContain('1 day ago')
  expect(document.body.textContent).not.toContain('10 min. ago')
  expect(document.body.textContent).not.toContain('just now')
})

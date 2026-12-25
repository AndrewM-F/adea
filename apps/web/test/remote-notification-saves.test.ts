// Notification choices on a phone are sent one after another. One that failed to save must not
// undo what the person picked after it: the later save carries every choice.
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import type { PushPreferences } from '@adea-ai/types/push'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register({ url: 'http://localhost/settings' })

const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: (title: string) => toasts.push(title),
    dismiss: () => undefined,
  },
}))

let stored: PushPreferences
let sends: { preferences: PushPreferences; settle: PromiseWithResolvers<void> }[] = []
const realPush = { ...(await import('../src/lib/push/client')) }
mock.module('../src/lib/push/client', () => ({
  ...realPush,
  readPushState: async () => ({ state: 'on', device: { id: 'dev_1', preferences: stored } }),
  savePushPreferences: async (preferences: PushPreferences) => {
    const settle = Promise.withResolvers<void>()
    sends.push({ preferences, settle })
    await settle.promise
    stored = preferences
    return { id: 'dev_1', preferences: stored }
  },
}))

const { createComponent, render } = await import('@solidjs/web')
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import('@tanstack/solid-router')
const { RemoteShell } = await import('../src/components/remote/remote-shell')
const { NotificationsPage } = await import('../src/components/remote/settings/notifications-page')

const request = spyOn(globalThis, 'fetch').mockImplementation(
  (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch
)
let dispose: (() => void) | undefined
beforeEach(async () => {
  toasts.length = 0
  sends = []
  stored = {
    approvals: true,
    input: true,
    finished: false,
    errors: false,
    replies: false,
    quietHours: { enabled: false, from: '22:00', to: '07:00', timeZone: '' },
  } as PushPreferences
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/settings',
    component: () =>
      createComponent(RemoteShell, {
        get children() {
          return createComponent(NotificationsPage, {})
        },
      }),
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ['/settings'] }),
  })
  await router.load()
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => createComponent(RouterProvider, { router: router as never }), host)
  await waitFor(() => !!toggle('Failures'), 'the choices did not show')
})
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  request.mockRestore()
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

async function waitFor(read: () => boolean, message: string) {
  const deadline = Date.now() + 4000
  while (!read()) {
    if (Date.now() > deadline)
      throw new Error(`${message}: ${document.body.textContent?.slice(0, 300)}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const toggle = (name: string) =>
  document.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${name}"]`)
const on = (name: string) => toggle(name)!.checked

test('a save that failed leaves the choices made after it', async () => {
  toggle('Task finished')!.click()
  await waitFor(() => sends.length === 1, 'the first choice was not sent')
  toggle('Failures')!.click()
  await settle()
  sends[0]!.settle.reject(new Error('offline'))
  await waitFor(() => sends.length === 2, 'the second choice was not sent')
  await settle()
  sends[1]!.settle.resolve()
  await settle()
  expect(stored).toMatchObject({ finished: true, errors: true })
  expect([on('Task finished'), on('Failures')]).toEqual([true, true])
  // Everything picked was saved, so nothing is reported.
  expect(toasts).toEqual([])
})

test('the last save failing shows what is stored and says so', async () => {
  toggle('Task finished')!.click()
  await waitFor(() => sends.length === 1, 'the choice was not sent')
  sends[0]!.settle.reject(new Error('offline'))
  await waitFor(() => !on('Task finished'), 'the choice was not put back')
  expect(toasts).toEqual(["Couldn't save that"])
})
